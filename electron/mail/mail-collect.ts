import { createHash } from 'node:crypto'
import { openMailSession, type MailHeader, type OpenMailSocket, type ReadOnlyMailSession } from './imap-session'
import type { StoredFilteredMail, StoredMail, StoredMailbox, StoredSender } from './mail-records'
import { classifyMail, detectImpersonation, findBlockReason, type MailRuleSettings } from './mail-rules'
import { cleanHtmlText, cleanPlainText, detectForeignLanguage, maskLinks, MAX_MAIL_TEXT } from './mail-text'
import { decodeMailPart, parseMailHeader, trimToLength, type MailSender } from './mime-decode'
import { mailLoginNames, mailProviders, resolveMailHost } from './providers'

/** 每个邮箱一次最多读这么多封新信，再多的记个数。 */
export const MAX_NEW_MAILS = 50
const MAX_RUN_BYTES = 48 * 1024 * 1024
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

export type MailboxAccess = Pick<StoredMailbox, 'mailboxId' | 'providerId' | 'address' | 'credential'>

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

export function createMailId(mailboxId: string, uidValidity: string, uid: number): string {
  return createHash('sha256').update(`${mailboxId}\n${uidValidity}\n${uid}`).digest('hex').slice(0, 32)
}

/** 平时看最近 24 小时。上一次收信稍早了一点的，从那时接着看，免得两次之间漏掉几分钟；停了好几天的不往回补。 */
export function resolveWindowStart(now: Date, receivedUntil: string | null): Date {
  const usual = now.getTime() - DAY_MS
  const previous = receivedUntil === null ? Number.NaN : Date.parse(receivedUntil)
  return new Date(previous < usual && previous >= usual - 3 * HOUR_MS ? previous : usual)
}

/** 解码、去掉网页标签以后的全文，还没过滤，也没裁。只在内存里过一下，不写盘、不进日志。 */
export interface ReceivedMail {
  readonly mailId: string
  readonly sender: MailSender
  readonly receivedAt: Date
  readonly subject: string
  readonly fullText: string
  readonly truncated: boolean
  readonly linkCount: number
}

export interface MailboxCollection {
  /** 时间范围内、以前已经整理过的，没有重新下载。 */
  readonly knownIds: readonly string[]
  readonly skipped: number
}

export interface CollectMailboxOptions extends MailConnection {
  readonly mailbox: MailboxAccess
  readonly since: Date
  readonly isKnown: (mailId: string) => boolean
  readonly onMail: (mail: ReceivedMail) => void
}

async function readText(session: ReadOnlyMailSession, { uid, parts }: MailHeader): Promise<{ readonly text: string; readonly linkCount: number; readonly truncated: boolean }> {
  for (const part of parts) {
    const { bytes, truncated } = await session.fetchText(uid, part)
    const decoded = decodeMailPart(bytes, part)
    const cleaned = part.kind === 'html' ? cleanHtmlText(decoded) : cleanPlainText(decoded)
    // 有的信纯文字那份是空的，字都在网页那份里。
    if (cleaned.text) return { ...cleaned, truncated }
  }
  return { text: '', linkCount: 0, truncated: false }
}

export async function collectMailbox(options: CollectMailboxOptions): Promise<MailboxCollection> {
  const { mailbox, since, isKnown, onMail } = options
  const session = await openMailbox(mailbox, options)
  try {
    // SINCE 只看日期，还是服务器那边的日期，先多要一天，再按收到的时间细分。
    const uids = await session.searchSince(new Date(since.getTime() - DAY_MS))
    const dates = uids.length > 0 ? await session.fetchDates(uids) : new Map<number, Date>()
    const recent = [...dates].filter(([, date]) => date.getTime() > since.getTime()).sort((left, right) => right[1].getTime() - left[1].getTime() || right[0] - left[0])
    const knownIds: string[] = []
    const fresh: number[] = []
    for (const [uid] of recent) {
      const mailId = createMailId(mailbox.mailboxId, session.uidValidity, uid)
      if (isKnown(mailId)) knownIds.push(mailId)
      else fresh.push(uid)
    }
    const wanted = fresh.slice(0, MAX_NEW_MAILS)
    for (const header of wanted.length > 0 ? await session.fetchHeaders(wanted) : []) {
      const receivedAt = dates.get(header.uid)
      if (!receivedAt) continue
      const { sender, subject } = parseMailHeader(header.header)
      const title = maskLinks(subject)
      const { text, linkCount, truncated } = await readText(session, header)
      onMail({ mailId: createMailId(mailbox.mailboxId, session.uidValidity, header.uid), sender, receivedAt, subject: title.text, fullText: text, truncated, linkCount: linkCount + title.count })
    }
    return { knownIds, skipped: fresh.length - wanted.length }
  } finally {
    session.close()
  }
}

/** 先拿全文过滤，再裁：账单的字样、客户加的关键词常在最后一段。 */
export function screenMail(mailbox: MailboxAccess, mail: ReceivedMail, rules: MailRuleSettings, isImportant: (address: string) => boolean): StoredMail | StoredFilteredMail {
  const { mailId, sender, subject, fullText } = mail
  const matched = classifyMail(subject, fullText, sender)
  const reason = findBlockReason({ subject, text: fullText, sender, matched }, rules)
  if (reason) return { mailId, mailboxId: mailbox.mailboxId, reason }
  const text = trimToLength(fullText, MAX_MAIL_TEXT).trimEnd()
  return {
    mailId, mailboxId: mailbox.mailboxId, providerId: mailbox.providerId,
    senderName: sender.name, senderAddress: sender.address, receivedAt: mail.receivedAt.toISOString(), subject, text,
    truncated: mail.truncated || fullText.length > MAX_MAIL_TEXT, linkCount: mail.linkCount,
    matched, checkedKeywords: rules.blockedKeywords, foreignLanguage: detectForeignLanguage(`${subject}\n${fullText}`), impersonation: detectImpersonation(sender, subject, fullText),
    state: 'waiting', conclusion: null, done: false, bucketOverride: null, important: isImportant(sender.address), drafts: [], translation: null, pendingRequests: [],
  }
}

const SENDER_DAYS = 30
const MAX_SENDER_MAILS = 2_000
const MAX_SENDERS = 500

/** 只读发件人那一栏，数一数谁常来信，给客户挑“不发给 AI”的人用。 */
export async function collectFrequentSenders(session: ReadOnlyMailSession, now: Date): Promise<readonly StoredSender[]> {
  const uids = (await session.searchSince(new Date(now.getTime() - SENDER_DAYS * DAY_MS))).slice(0, MAX_SENDER_MAILS)
  const senders = new Map<string, StoredSender>()
  for (const header of uids.length > 0 ? await session.fetchSenders(uids) : []) {
    const { address, name } = parseMailHeader(header).sender
    if (address.includes('@')) senders.set(address, { address, name: senders.get(address)?.name ?? name, count: (senders.get(address)?.count ?? 0) + 1 })
  }
  return [...senders.values()].sort((left, right) => right.count - left.count).slice(0, MAX_SENDERS)
}
