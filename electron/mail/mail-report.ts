import type { MailBody, MailBucket, MailItem, MailReport, MailReportSummary, MailRerunOption, MailRunPhase } from '../ui-bridge/core/mail-contract'
import { localDay, parseDayText } from './mail-dates'
import type { MailBlockReason } from './mail-rules'
import type { StoredFilteredMail, StoredMail, StoredReminder, StoredReport } from './mail-records'
import { locateQuote, splitMailParagraphs } from './mail-text'

/** 存着的记录变成画面要的样子，全是纯函数。发件地址、授权码、类别这些只留在主进程。 */

export function isSuspicious(mail: Pick<StoredMail, 'impersonation' | 'conclusion'>): boolean {
  return mail.impersonation !== null || Boolean(mail.conclusion?.scam)
}

function resolveBucket(mail: StoredMail): MailBucket {
  if (mail.bucketOverride) return mail.bucketOverride
  // 像骗人的不能排在“待回复”里催客户回。
  if (isSuspicious(mail)) return 'other'
  if (mail.important && mail.conclusion?.bucket !== 'due') return 'reply'
  const { conclusion } = mail
  // 说快到期却拿不出信里的原话，不能当真，请客户自己看。
  if (!conclusion || (conclusion.bucket === 'due' && conclusion.deadline === null)) return 'other'
  return conclusion.bucket
}

export function needsLook(mail: StoredMail): boolean {
  if (mail.state === 'done') return mail.conclusion?.bucket === 'due' && mail.conclusion.deadline === null
  return mail.state !== 'waiting' && mail.state !== 'sent'
}

/** 今天、明天就到期的，前一天已经过了或就是今天，提醒没有意义。 */
export function canRemind(mail: StoredMail, now: Date): boolean {
  const date = mail.conclusion?.deadline?.date
  const day = date ? parseDayText(date) : null
  return day !== null && !mail.done && day >= localDay(now) + 2
}

export function buildMailItem(mail: StoredMail, reminders: readonly StoredReminder[], now: Date): MailItem {
  const { conclusion } = mail
  const suspicious = isSuspicious(mail)
  const bucket = resolveBucket(mail)
  return {
    mailId: mail.mailId, mailboxId: mail.mailboxId, providerId: mail.providerId, senderName: mail.senderName, receivedAt: mail.receivedAt, subject: mail.subject,
    bucket,
    summary: conclusion?.summary ?? null,
    needsLook: needsLook(mail),
    deadline: conclusion?.deadline ?? null,
    replyOptions: suspicious ? [] : conclusion?.replies ?? [],
    suspicious,
    foreignLanguage: mail.foreignLanguage,
    truncated: mail.truncated, done: mail.done, importantSender: mail.important,
    canMarkImportant: mail.senderAddress.includes('@'),
    reminder: reminders.some(({ mailId }) => mailId === mail.mailId) ? 'on' : canRemind(mail, now) ? 'off' : 'unavailable',
  }
}

/** 余额不足只能用原来的型号。这一批里有结果不明的，不管这次停在哪，都要说清可能已经扣过费。 */
export function resolveRerun({ status, mails }: Pick<StoredReport, 'status' | 'mails'>): MailRerunOption {
  const mayHaveCharged = mails.some(({ state }) => state === 'unknown')
  switch (status) {
    case 'running':
    case 'ready':
    case 'mailbox-failed':
      return { kind: 'none' }
    case 'insufficient-balance':
      return { kind: 'same-model', mayHaveCharged }
    case 'model-busy':
    case 'model-unavailable':
    case 'subscription-limit':
    case 'analysis-failed':
      return { kind: 'any-model', mayHaveCharged }
    case 'result-unknown':
      return { kind: 'any-model', mayHaveCharged: true }
  }
}

function countReasons(filtered: readonly StoredFilteredMail[]): Readonly<Record<MailBlockReason, number>> {
  const counts = { verification: 0, bank: 0, medical: 0, payroll: 0, custom: 0 }
  for (const { reason } of filtered) counts[reason] += 1
  return counts
}

export function buildReportView(report: StoredReport, phase: MailRunPhase | null, reminders: readonly StoredReminder[], now: Date): MailReport {
  return {
    reportId: report.reportId, date: report.date, status: report.status, phase,
    receivedCount: report.mails.length + report.filtered.length,
    skippedCount: Object.values(report.skipped).reduce((total, count) => total + count, 0),
    undatedCount: Object.values(report.undated ?? {}).reduce((total, count) => total + count, 0),
    items: report.mails.map((mail) => buildMailItem(mail, reminders, now)),
    filtered: countReasons(report.filtered),
    failedMailboxIds: report.failedMailboxIds,
    lateGeneratedAt: report.lateGeneratedAt,
    aiFamily: report.aiFamily,
    rerun: resolveRerun(report),
  }
}

export function buildReportSummary(report: StoredReport): MailReportSummary {
  return {
    reportId: report.reportId, date: report.date, status: report.status,
    pendingReplyCount: report.mails.filter((mail) => !mail.done && resolveBucket(mail) === 'reply').length,
    startedAt: report.createdAt,
    analyzedCount: report.mails.filter(({ conclusion }) => conclusion !== null).length,
  }
}

export function buildMailBody(mail: StoredMail): MailBody {
  const paragraphs = splitMailParagraphs(mail.text)
  const { conclusion } = mail
  return {
    mailId: mail.mailId, paragraphs,
    quote: conclusion && locateQuote(paragraphs, conclusion.quote),
    suspiciousNote: mail.impersonation ?? conclusion?.scam?.reason ?? null,
    suspiciousQuote: conclusion?.scam ? locateQuote(paragraphs, conclusion.scam.quote) : null,
    hiddenLinkCount: mail.linkCount,
    translation: mail.translation,
    ...(mail.drafts.length > 0 && !isSuspicious(mail) && {
      replyDrafts: mail.drafts.map(({ source, parts, chineseMeaning }) => ({ mailId: mail.mailId, source, parts, chineseMeaning })),
    }),
  }
}

/** 从新到旧。同一天有几份时，正在整理的、后建的在前，画面只取第一份。 */
export function sortReports(reports: Iterable<StoredReport>): readonly StoredReport[] {
  return [...reports].sort((left, right) => right.date.localeCompare(left.date) || right.createdAt.localeCompare(left.createdAt))
}
