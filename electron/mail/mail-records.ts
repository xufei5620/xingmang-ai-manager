import { isRecord } from '../input-guards'
import { isLocalSlot, type LocalSlot } from '../automations/schedule'
import {
  MAIL_LIMITS, type MailAiFamily, type MailboxHealth, type MailBucket, type MailDeadline, type MailDraftPart, type MailPrivacyCategory, type MailProviderId, type MailReplyDraft, type MailReplyOption,
  type MailReportStatus, type MailTranslation,
} from '../ui-bridge/core/mail-contract'
import { parseDayText } from './mail-dates'
import type { MailBlockReason, MailSensitivity } from './mail-rules'
import { isMailProviderId, normalizeMailAddress } from './providers'

/** 只存本机的邮件编号，限制连续手动更新时在设置文件里占用的空间。 */
export const MAX_RETRY_IDS = 5_000
export const MAX_REMINDERS = 1_000

export interface StoredMailbox {
  readonly mailboxId: string
  /** 邮箱编号用于认出同一封信。另记这次连接，避免断开前的文件在重连后又显示出来。 */
  readonly connectionId?: string
  readonly providerId: MailProviderId
  readonly address: string
  /** 只跟着整份加密文件走，不进日志，也没有任何方法把它返回去（I3）。 */
  readonly credential: string
  readonly health: MailboxHealth
  /** 跟授权失效一样要暂停连接，但客户要先去邮箱网页开启收信服务。 */
  readonly serviceOff?: boolean
  /** 上一次收信收到什么时候，用来接上两次之间空出来的那几分钟。 */
  readonly receivedUntil: string | null
  /** 上一次没连上，或者没收完：从什么时候起的信还没收到。下次从这里接着看，全收完了才去掉。 */
  readonly missedSince?: string
  /** 信头或正文没收到的，先试过的排在前面。 */
  readonly retryMailIds?: readonly string[]
  /** 从什么时候起要客户处理的。同一次连不上只算一次，连上了就去掉。 */
  readonly failingSince?: string
  /** 最近 30 天来信的人，只在本机数，不发给 AI。 */
  readonly senders: readonly StoredSender[]
}

export interface StoredSender {
  readonly address: string
  readonly name: string
  /** 哪一天来了几封，天按 localDay 数。分开记才能把满 30 天的去掉。 */
  readonly days: readonly (readonly [day: number, count: number])[]
}

export interface StoredProfile {
  readonly revision: number
  readonly dailyTime: string
  readonly aiFamily: MailAiFamily | null
  readonly filtered: Readonly<Record<MailPrivacyCategory, boolean>>
  readonly blockedKeywords: readonly string[]
  readonly blockedSenders: readonly StoredContact[]
  readonly importantSenders: readonly string[]
  /** 和名单一起落盘，表明这次标记已全部写完。 */
  readonly importantChangeId?: string
  readonly consent: { readonly acceptedAt: string; readonly aiFamily: MailAiFamily } | null
  readonly enabled: boolean
  /** 定时用的两项，原样存、原样还给 electron/automations/scheduler.ts。 */
  readonly after: LocalSlot | null
  readonly before?: LocalSlot
  /** 登录过期后即使先退出软件，也只从重新登录以后的时间点开始收。 */
  readonly skipCatchUp?: boolean
  /** 领了号、还有信没收到的那一次。重开软件、网络恢复以后可以再收。 */
  readonly owed: string | null
  /** 部分邮箱已经收好时只补剩下的。新一轮定时收信和旧版记录没有这张名单。 */
  readonly owedMailboxIds?: readonly string[]
  readonly mailboxes: readonly StoredMailbox[]
  /** 这一份是上一份读不懂以后重新建的：那时候的邮箱编号，它们的汇报先留着，断开同一家邮箱时一起删。 */
  readonly former?: readonly string[]
}

export interface StoredContact {
  readonly address: string
  readonly name: string
}

/** waiting 没发；sent 交出去了还没有结果；unknown 结果不明；done 有结论；missed 发了但没有能用的结论；unsent 超出一天的字数。 */
export type StoredMailState = 'waiting' | 'sent' | 'unknown' | 'done' | 'missed' | 'unsent'

export interface StoredConclusion {
  readonly bucket: MailBucket
  readonly summary: string
  readonly quote: string
  readonly deadline: MailDeadline | null
  readonly replies: readonly MailReplyOption[]
  readonly scam: { readonly quote: string; readonly reason: string } | null
}

export interface StoredDraft {
  readonly key: string
  readonly source: MailReplyDraft['source']
  readonly parts: readonly MailDraftPart[]
  readonly chineseMeaning: string | null
}

export interface StoredMail {
  /** 邮箱、收件箱编号、信的编号合起来的哈希，在哪一份汇报里都一样。 */
  readonly mailId: string
  readonly mailboxId: string
  readonly providerId: MailProviderId
  readonly senderName: string
  readonly senderAddress: string
  readonly receivedAt: string
  readonly subject: string
  readonly text: string
  readonly truncated: boolean
  /** 太大，当时就没下载全：再下载一次也一样，后面有没有客户的关键词永远查不了。 */
  readonly isPartial?: true
  readonly linkCount: number
  /** 按没裁过的全文认出来的类别，以后收紧规则时照它核对。 */
  readonly matched: readonly MailSensitivity[]
  /** 裁之前拿这几个关键词查过全文。裁过的信后来加了新词，就没法再查了。 */
  readonly checkedKeywords: readonly string[]
  readonly foreignLanguage: string | null
  readonly impersonation: string | null
  readonly state: StoredMailState
  readonly conclusion: StoredConclusion | null
  readonly done: boolean
  readonly bucketOverride: MailBucket | null
  readonly important: boolean
  readonly drafts: readonly StoredDraft[]
  readonly translation: MailTranslation | null
  /** 交出去了、还没告诉客户结果的草稿或翻译。 */
  readonly pendingRequests: readonly string[]
}

/** 挡下来的只记哪一封、为什么，不留发件人、标题和正文。 */
export interface StoredFilteredMail {
  readonly mailId: string
  readonly mailboxId: string
  readonly reason: MailBlockReason
  /** 客户自己定的规则挡下来的，记着当时是哪一套：没变就不用重新下载。 */
  readonly customRules?: string
  /** 挡下来以前已经交给过 AI。规则又放宽了，也不能当成没发过的自动再发。 */
  readonly wasSent?: true
}

/** 规则变化后需要重读，但还没读到。不能再当作已收，也不能忘掉可能已经扣过费。 */
export interface StoredRecheck {
  readonly mailId: string
  readonly mailboxId: string
  readonly wasSent: boolean
}

/** 只留编号和日期，不随七天的汇报轮换。明确未扣费和客户主动断开都另记，不删交接凭据。 */
export interface StoredHandover {
  readonly mailId: string
  readonly mailboxId: string
  readonly day: number
  readonly status: 'sent' | 'not-charged' | 'disconnected'
}

/** 不复制原信。只有同一份内容才能沿用以前的回信、翻译和未决请求。 */
export interface StoredMailEdit extends Pick<StoredMail, 'mailId' | 'mailboxId' | 'done' | 'bucketOverride' | 'important' | 'drafts' | 'translation' | 'pendingRequests'> {
  readonly connectionId?: string
  readonly day: number
  readonly fingerprint: string
}

export interface StoredMailHistory {
  readonly version: 1
  /** 只记最后一次改名单的那封信。其他信的标记可能本来就跟现在的名单不同。 */
  readonly importantChange?: { readonly id: string; readonly mailId: string; readonly before: boolean }
  /** 独立记录读不懂后开始重建的时刻。当天跳过自动整理，之前的信以后也不能自动重发。 */
  readonly recoveredAt?: string
  /** 重建以前最后一次收信。只记一次，不能被重建之后的新汇报推向未来。 */
  readonly collectedBeforeRecovery?: string
  readonly handovers: readonly StoredHandover[]
  readonly edits: readonly StoredMailEdit[]
}

export interface StoredReport {
  readonly reportId: string
  /** 开始收信时的连接。旧版邮箱没有连接编号，按原来的邮箱编号核对。 */
  readonly connectionIds?: readonly string[]
  readonly date: string
  readonly createdAt: string
  /** 客户点「重新分析」的时间，点一次换一次。 */
  readonly rerunAt?: string
  readonly status: MailReportStatus
  readonly mails: readonly StoredMail[]
  readonly filtered: readonly StoredFilteredMail[]
  readonly rechecks?: readonly StoredRecheck[]
  /** 每个邮箱还有几封没读，键是邮箱编号。 */
  readonly skipped: Readonly<Record<string, number>>
  /** 没读的里面，收信日期还不能确定的数量。旧汇报没有这一项。 */
  readonly undated?: Readonly<Record<string, number>>
  readonly failedMailboxIds: readonly string[]
  readonly lateGeneratedAt: string | null
  readonly aiFamily: MailAiFamily | null
}

/** 跟汇报分开存：汇报七天就清，提醒要活到期限前一天。 */
export interface StoredReminder {
  readonly mailId: string
  readonly connectionId?: string
  readonly mailboxId: string
  readonly dueDate: string
  readonly summary: string
  /** 上一次核准的本地日期，旧记录没有，不能拿截止日推算。 */
  readonly checkedOn?: string
  /** 到点时待查看的记录已满。即使过了截止日也要补发，不能按普通过期项清掉。 */
  readonly waitingForSpace?: true
}

/** 已到期、还没打开的提醒。触发时间也要保留，重启时不能当成刚收到的。 */
export interface DeliveredReminder extends Omit<StoredReminder, 'checkedOn' | 'waitingForSpace'> {
  readonly at: string
}

export const defaultMailProfile: StoredProfile = {
  revision: 1, dailyTime: '08:00', aiFamily: null, filtered: { bank: true, medical: true, payroll: true }, blockedKeywords: [], blockedSenders: [], importantSenders: [],
  consent: null, enabled: false, after: null, owed: null, mailboxes: [],
}

export const mailAiFamilies: readonly MailAiFamily[] = ['deepseek', 'gpt', 'claude', 'grok', 'gemini']
const buckets: readonly MailBucket[] = ['reply', 'due', 'other']
const states: readonly StoredMailState[] = ['waiting', 'sent', 'unknown', 'done', 'missed', 'unsent']
const statuses: readonly MailReportStatus[] = ['running', 'ready', 'mailbox-failed', 'model-busy', 'model-unavailable', 'insufficient-balance', 'subscription-limit', 'result-unknown', 'analysis-failed']
const sensitivities: readonly MailSensitivity[] = ['verification', 'bank', 'medical', 'payroll']
const blockReasons: readonly MailBlockReason[] = [...sensitivities, 'custom']
const healths: readonly MailboxHealth[] = ['ok', 'credential-invalid', 'unreachable']
const blankKinds = ['price', 'date', 'quantity', 'phone', 'address', 'account', 'link'] as const

/** 文件是自己加密写的，读不通多半是旧版本留下的。哪里不对就整份不认，不猜。 */
class InvalidRecord extends Error {}

function fail(): never {
  throw new InvalidRecord()
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : fail()
}

function text(value: unknown, maximum: number): string {
  return typeof value === 'string' && value.length <= maximum ? value : fail()
}

function flag(value: unknown): boolean {
  return typeof value === 'boolean' ? value : fail()
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fail()
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  return allowed.find((candidate) => candidate === value) ?? fail()
}

function optional<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null || value === undefined ? null : read(value)
}

function list<T>(value: unknown, maximum: number, read: (value: unknown) => T): readonly T[] {
  return Array.isArray(value) && value.length <= maximum ? value.map((item: unknown) => read(item)) : fail()
}

export function isMailRecordId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9-]{8,64}$/.test(value)
}

function identifier(value: unknown): string {
  return isMailRecordId(value) ? value : fail()
}

function readConnection(value: unknown): { connectionId?: string } {
  return value === undefined ? {} : { connectionId: identifier(value) }
}

function moment(value: unknown): string {
  const written = text(value, 40)
  return Number.isNaN(Date.parse(written)) ? fail() : written
}

function day(value: unknown): string {
  const written = text(value, 10)
  return parseDayText(written) === null ? fail() : written
}

export function isDailyTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):(?:00|30)$/.test(value)
}

function slot(value: unknown): LocalSlot {
  return isLocalSlot(value) ? value : fail()
}

function parse<T>(read: () => T): T | null {
  try {
    return read()
  } catch (error) {
    if (error instanceof InvalidRecord) return null
    throw error
  }
}

function readMailbox(value: unknown): StoredMailbox {
  const { mailboxId, connectionId, providerId, address, credential, health, serviceOff, receivedUntil, missedSince, retryMailIds, failingSince, senders } = record(value)
  return {
    mailboxId: identifier(mailboxId),
    ...readConnection(connectionId),
    providerId: isMailProviderId(providerId) ? providerId : fail(),
    address: normalizeMailAddress(text(address, 254)) ?? fail(),
    credential: text(credential, 64),
    health: oneOf(health, healths),
    ...(serviceOff === undefined ? {} : { serviceOff: flag(serviceOff) }),
    receivedUntil: optional(receivedUntil, moment),
    ...(missedSince === undefined ? {} : { missedSince: moment(missedSince) }),
    ...(retryMailIds === undefined ? {} : { retryMailIds: list(retryMailIds, MAX_RETRY_IDS, identifier) }),
    ...(failingSince === undefined ? {} : { failingSince: moment(failingSince) }),
    senders: list(senders, 500, (item) => {
      const sender = record(item)
      return {
        address: text(sender.address, 254), name: text(sender.name, 200),
        days: list(sender.days, 60, (entry) => Array.isArray(entry) && entry.length === 2 ? [count(entry[0]), count(entry[1])] as const : fail()),
      }
    }),
  }
}

export function parseMailProfile(value: unknown): StoredProfile | null {
  return parse(() => {
    const profile = record(value)
    const { filtered, consent, before, former } = profile
    const accepted = optional(consent, record)
    return {
      revision: count(profile.revision),
      dailyTime: isDailyTime(profile.dailyTime) ? profile.dailyTime : defaultMailProfile.dailyTime,
      aiFamily: optional(profile.aiFamily, (family) => oneOf(family, mailAiFamilies)),
      // 少写了哪一类，一律当成不发给 AI。
      filtered: { bank: !isRecord(filtered) || filtered.bank !== false, medical: !isRecord(filtered) || filtered.medical !== false, payroll: !isRecord(filtered) || filtered.payroll !== false },
      blockedKeywords: list(profile.blockedKeywords, MAIL_LIMITS.maxBlockedKeywords, (keyword) => text(keyword, MAIL_LIMITS.maxKeywordLength)),
      blockedSenders: list(profile.blockedSenders, MAIL_LIMITS.maxBlockedSenders, (item) => {
        const sender = record(item)
        return { address: text(sender.address, 254), name: text(sender.name, 200) }
      }),
      importantSenders: list(profile.importantSenders, 1_000, (address) => text(address, 254)),
      ...(profile.importantChangeId === undefined ? {} : { importantChangeId: identifier(profile.importantChangeId) }),
      consent: accepted && { acceptedAt: moment(accepted.acceptedAt), aiFamily: oneOf(accepted.aiFamily, mailAiFamilies) },
      enabled: flag(profile.enabled),
      after: optional(profile.after, slot),
      ...(before === undefined ? {} : { before: slot(before) }),
      ...(profile.skipCatchUp === undefined ? {} : { skipCatchUp: flag(profile.skipCatchUp) }),
      owed: optional(profile.owed, moment),
      ...(profile.owedMailboxIds === undefined ? {} : { owedMailboxIds: list(profile.owedMailboxIds, MAIL_LIMITS.maxMailboxes, identifier) }),
      mailboxes: list(profile.mailboxes, MAIL_LIMITS.maxMailboxes, readMailbox),
      ...(former === undefined ? {} : { former: list(former, 100, identifier) }),
    }
  })
}

function readDraftPart(value: unknown): MailDraftPart {
  const part = record(value)
  if (part.kind === 'text') return { kind: 'text', text: text(part.text, 10_000) }
  if (part.kind !== 'blank') return fail()
  return { kind: 'blank', blankId: text(part.blankId, 20), blank: oneOf(part.blank, blankKinds), label: text(part.label, 20) }
}

function readDraft(value: unknown): StoredDraft {
  const { key, source, parts, chineseMeaning } = record(value)
  const origin = record(source)
  return {
    key: text(key, 300),
    source: origin.optionId === undefined ? { instruction: text(origin.instruction, MAIL_LIMITS.maxInstructionLength) } : { optionId: text(origin.optionId, 20) },
    parts: list(parts, 500, readDraftPart),
    chineseMeaning: optional(chineseMeaning, (meaning) => text(meaning, 20_000)),
  }
}

function readConclusion(value: unknown): StoredConclusion {
  const { bucket, summary, quote, deadline, replies, scam } = record(value)
  const limit = optional(deadline, record)
  const warning = optional(scam, record)
  return {
    bucket: oneOf(bucket, buckets),
    summary: text(summary, 400),
    quote: text(quote, 2_000),
    deadline: limit && { text: text(limit.text, 200), date: optional(limit.date, day) },
    replies: list(replies, MAIL_LIMITS.maxReplyOptions, (item) => {
      const reply = record(item)
      return { optionId: text(reply.optionId, 20), label: text(reply.label, 100) }
    }),
    scam: warning && { quote: text(warning.quote, 2_000), reason: text(warning.reason, 400) },
  }
}

function readTranslation(value: unknown): MailTranslation {
  const { subject, paragraphs, numbersMismatch } = record(value)
  return {
    subject: text(subject, 1_000),
    paragraphs: list(paragraphs, 1_000, (item) => {
      const paragraph = record(item)
      return { text: text(paragraph.text, 10_000), translated: flag(paragraph.translated) }
    }),
    numbersMismatch: flag(numbersMismatch),
  }
}

function readEdits(mail: Record<string, unknown>) {
  return {
    done: flag(mail.done),
    bucketOverride: optional(mail.bucketOverride, (bucket) => oneOf(bucket, buckets)),
    important: flag(mail.important),
    drafts: list(mail.drafts, MAX_DRAFTS, readDraft),
    translation: optional(mail.translation, readTranslation),
    pendingRequests: list(mail.pendingRequests, 50, (key) => text(key, 300)),
  }
}

export function parseMailHistory(value: unknown): StoredMailHistory | null {
  return parse(() => {
    const history = record(value)
    if (history.version !== 1) fail()
    const handovers = list(history.handovers, 300_000, (item): StoredHandover => {
      const entry = record(item)
      return {
        mailId: identifier(entry.mailId), mailboxId: identifier(entry.mailboxId), day: count(entry.day),
        status: oneOf(entry.status, ['sent', 'not-charged', 'disconnected'] as const),
      }
    })
    const edits = list(history.edits, 35_000, (item): StoredMailEdit => {
      const entry = record(item)
      return {
        mailId: identifier(entry.mailId), mailboxId: identifier(entry.mailboxId), day: count(entry.day),
        fingerprint: identifier(entry.fingerprint), ...readConnection(entry.connectionId), ...readEdits(entry),
      }
    })
    if (new Set(handovers.map(({ mailId }) => mailId)).size !== handovers.length || new Set(edits.map(({ mailId }) => mailId)).size !== edits.length) fail()
    const change = optional(history.importantChange, record)
    return {
      version: 1, handovers, edits,
      ...(change && { importantChange: { id: identifier(change.id), mailId: identifier(change.mailId), before: flag(change.before) } }),
      ...(history.recoveredAt === undefined ? {} : { recoveredAt: moment(history.recoveredAt) }),
      ...(history.collectedBeforeRecovery === undefined ? {} : { collectedBeforeRecovery: moment(history.collectedBeforeRecovery) }),
    }
  })
}

function readMail(value: unknown): StoredMail {
  const mail = record(value)
  return {
    mailId: identifier(mail.mailId),
    mailboxId: identifier(mail.mailboxId),
    providerId: isMailProviderId(mail.providerId) ? mail.providerId : fail(),
    senderName: text(mail.senderName, 400),
    senderAddress: text(mail.senderAddress, 400),
    receivedAt: moment(mail.receivedAt),
    subject: text(mail.subject, 1_000),
    text: text(mail.text, 10_000),
    truncated: flag(mail.truncated),
    ...(mail.isPartial === true ? { isPartial: true as const } : {}),
    linkCount: count(mail.linkCount),
    matched: list(mail.matched, 4, (item) => oneOf(item, sensitivities)),
    checkedKeywords: list(mail.checkedKeywords, MAIL_LIMITS.maxBlockedKeywords, (keyword) => text(keyword, MAIL_LIMITS.maxKeywordLength)),
    foreignLanguage: optional(mail.foreignLanguage, (language) => text(language, 20)),
    impersonation: optional(mail.impersonation, (note) => text(note, 200)),
    state: oneOf(mail.state, states),
    conclusion: optional(mail.conclusion, readConclusion),
    ...readEdits(mail),
  }
}

export const MAX_DRAFTS = 20

function readMailboxCounts(value: unknown): Record<string, number> {
  return Object.fromEntries(Object.entries(record(value)).slice(0, 100).map(([mailboxId, amount]) => [identifier(mailboxId), count(amount)]))
}

// 早于 rechecks 的版本只认识 filtered。真实规则是十六进制摘要，这个保留值永远不会命中，
// 旧版会重新下载、核对过滤规则，但仍认得 wasSent。新版读回不能把同一封又算成被过滤。
const pendingRules = 'pending-recheck'

export function reportForStorage(report: StoredReport): StoredReport {
  const markers = report.rechecks?.filter(({ wasSent }) => wasSent)
  if (!markers?.length) return report
  return {
    ...report,
    filtered: [...report.filtered, ...markers.map(({ mailId, mailboxId }): StoredFilteredMail => ({
      mailId, mailboxId, reason: 'custom', customRules: pendingRules, wasSent: true,
    }))],
  }
}

export function parseMailReport(value: unknown): StoredReport | null {
  return parse(() => {
    const report = record(value)
    const skipped = readMailboxCounts(report.skipped)
    const undated = report.undated === undefined ? undefined : readMailboxCounts(report.undated)
    if (undated && Object.entries(undated).some(([id, amount]) => !Object.hasOwn(skipped, id) || amount > skipped[id])) fail()
    const rechecks = new Map<string, StoredRecheck>()
    for (const entry of list(report.rechecks === undefined ? [] : report.rechecks, 25_000, record)) {
      const mailId = identifier(entry.mailId)
      rechecks.set(mailId, { mailId, mailboxId: identifier(entry.mailboxId), wasSent: flag(entry.wasSent) })
    }
    const filtered: StoredFilteredMail[] = []
    for (const mail of list(report.filtered, 20_000, record)) {
      const mailId = identifier(mail.mailId)
      const mailboxId = identifier(mail.mailboxId)
      if (mail.reason === 'custom' && mail.customRules === pendingRules && mail.wasSent === true) {
        rechecks.set(mailId, { mailId, mailboxId, wasSent: true })
      } else {
        filtered.push({
          mailId, mailboxId, reason: oneOf(mail.reason, blockReasons),
          ...(mail.customRules === undefined ? {} : { customRules: identifier(mail.customRules) }),
          ...(mail.wasSent === true ? { wasSent: true as const } : {}),
        })
      }
    }
    if (rechecks.size > 25_000) fail()
    return {
      reportId: identifier(report.reportId),
      ...(report.connectionIds === undefined ? {} : { connectionIds: list(report.connectionIds, MAIL_LIMITS.maxMailboxes, identifier) }),
      date: day(report.date),
      createdAt: moment(report.createdAt),
      ...(report.rerunAt === undefined ? {} : { rerunAt: moment(report.rerunAt) }),
      status: oneOf(report.status, statuses),
      mails: list(report.mails, 5_000, readMail),
      filtered,
      ...(report.rechecks !== undefined || rechecks.size ? { rechecks: [...rechecks.values()] } : {}),
      skipped,
      ...(undated && { undated }),
      failedMailboxIds: list(report.failedMailboxIds, 100, identifier),
      lateGeneratedAt: optional(report.lateGeneratedAt, moment),
      aiFamily: optional(report.aiFamily, (family) => oneOf(family, mailAiFamilies)),
    }
  })
}

function readReminder(reminder: Record<string, unknown>): StoredReminder {
  return {
    mailId: identifier(reminder.mailId), mailboxId: identifier(reminder.mailboxId), ...readConnection(reminder.connectionId),
    dueDate: day(reminder.dueDate), summary: text(reminder.summary, 1_000),
  }
}

export function parseReminderInbox(value: unknown): readonly DeliveredReminder[] | null {
  return parse(() => list(record(value).delivered, MAX_REMINDERS, (item) => {
    const reminder = record(item)
    return { ...readReminder(reminder), at: moment(reminder.at) }
  }))
}

export function parseMailReminders(value: unknown): readonly StoredReminder[] | null {
  return parse(() => list(record(value).reminders, MAX_REMINDERS, (item) => {
    const reminder = record(item)
    const checkedOn = reminder.checkedOn
    return {
      ...readReminder(reminder),
      ...(reminder.waitingForSpace === true && { waitingForSpace: true as const }),
      ...(typeof checkedOn === 'string' && parseDayText(checkedOn) !== null ? { checkedOn } : {}),
    }
  }))
}
