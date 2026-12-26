import type { MailAiFamily, MailReportStatus } from '../ui-bridge/core/mail-contract'
import type { MailConnectionFailure } from './imap-session'
import { countMailsWithinLimit, type MailConclusion, type MailModelFailure } from './mail-ai'
import { resolveDeadline } from './mail-dates'
import type { StoredConclusion, StoredFilteredMail, StoredMail, StoredReminder, StoredReport } from './mail-records'
import { findBlockReason, type MailBlockReason, type MailRuleSettings } from './mail-rules'

/** 一次整理里怎么合并、挑哪些发、结果怎么记，全是纯函数；写盘和发请求在 mail-service.ts。 */

/**
 * 每次发给 AI 之前，按现在的规则再核一遍。`unverifiable`：信裁过，关键词是后来加的，
 * 后半段有没有那个词已经查不了，一律不发。
 */
export function reviewMail(mail: StoredMail, rules: MailRuleSettings): 'allowed' | 'unverifiable' | MailBlockReason {
  const reason = findBlockReason({ subject: mail.subject, text: mail.text, sender: { name: mail.senderName, address: mail.senderAddress }, matched: mail.matched }, rules)
  if (reason) return reason
  return mail.truncated && rules.blockedKeywords.some((keyword) => !mail.checkedKeywords.includes(keyword)) ? 'unverifiable' : 'allowed'
}

/** 还没发给 AI 的裁过的信，加了关键词以后要重新下载全文查一遍。 */
export function canReuseMail(mail: StoredMail, rules: MailRuleSettings): boolean {
  return (mail.state !== 'waiting' && mail.state !== 'unsent') || reviewMail(mail, rules) !== 'unverifiable'
}

/** 挡下来的信没留内容，规则放宽了就得重新下载；客户自己挡的说不准是哪一条，那一套变过就重新看。 */
export function canReuseFiltered({ reason, customRules }: StoredFilteredMail, rules: MailRuleSettings): boolean {
  if (reason === 'verification') return true
  return reason === 'custom' ? customRules === rules.customRules : rules.filtered[reason]
}

/** 只记编号和挡下来的原因，不留内容。 */
export function toFilteredMail({ mailId, mailboxId }: Pick<StoredFilteredMail, 'mailId' | 'mailboxId'>, reason: MailBlockReason, rules: MailRuleSettings): StoredFilteredMail {
  return { mailId, mailboxId, reason, ...(reason === 'custom' ? { customRules: rules.customRules } : {}) }
}

export interface MailboxOutcome {
  readonly mailboxId: string
  readonly failure: MailConnectionFailure | null
  readonly received: readonly (StoredMail | StoredFilteredMail)[]
  readonly knownIds: readonly string[]
  readonly skipped: number
}

function isKept(mail: StoredMail | StoredFilteredMail): mail is StoredMail {
  return 'state' in mail
}

function byNewest(left: StoredMail, right: StoredMail): number {
  return right.receivedAt.localeCompare(left.receivedAt) || left.mailId.localeCompare(right.mailId)
}

/** 新的一份接着同一天那份往下写：收过的信一封不丢，结论、草稿、客户改过的都带过来。 */
export function mergeReceived(
  report: StoredReport, previous: StoredReport | null, outcomes: readonly MailboxOutcome[], findKnown: (mailId: string) => StoredMail | StoredFilteredMail | undefined, rules: MailRuleSettings,
): StoredReport {
  const merged = new Map<string, StoredMail | StoredFilteredMail>()
  for (const mail of [...previous?.mails ?? [], ...previous?.filtered ?? []]) merged.set(mail.mailId, mail)
  for (const { knownIds, received } of outcomes) {
    for (const mailId of knownIds) {
      const known = findKnown(mailId)
      if (known) merged.set(mailId, known)
    }
    for (const mail of received) merged.set(mail.mailId, mail)
  }
  const mails: StoredMail[] = []
  const filtered: StoredFilteredMail[] = []
  for (const mail of merged.values()) {
    if (!isKept(mail)) {
      filtered.push(mail)
      continue
    }
    const review = reviewMail(mail, rules)
    if (review !== 'allowed' && review !== 'unverifiable') filtered.push(toFilteredMail(mail, review, rules))
    else mails.push(mail.state === 'unsent' ? { ...mail, state: 'waiting' } : mail)
  }
  const failed = outcomes.filter(({ failure }) => failure !== null).map(({ mailboxId }) => mailboxId)
  return {
    ...report, mails: mails.sort(byNewest), filtered, failedMailboxIds: failed,
    skipped: {
      ...Object.fromEntries(failed.flatMap((mailboxId) => previous?.skipped[mailboxId] ? [[mailboxId, previous.skipped[mailboxId]]] : [])),
      ...Object.fromEntries(outcomes.filter(({ failure, skipped }) => failure === null && skipped > 0).map(({ mailboxId, skipped }) => [mailboxId, skipped])),
    },
  }
}

export interface MailBatch {
  readonly report: StoredReport
  readonly mails: readonly StoredMail[]
}

/** 挑这次要发的，从新到旧。规则刚收紧的当场挡下，超出一天字数的不发，请客户自己看。 */
export function selectBatch(report: StoredReport, rules: MailRuleSettings): MailBatch {
  const filtered = [...report.filtered]
  const candidates: StoredMail[] = []
  const unsent = new Set<string>()
  for (const mail of report.mails) {
    if (mail.state !== 'waiting') continue
    const review = reviewMail(mail, rules)
    if (review === 'allowed') candidates.push(mail)
    else if (review === 'unverifiable') unsent.add(mail.mailId)
    else filtered.push(toFilteredMail(mail, review, rules))
  }
  candidates.sort(byNewest)
  const mails = candidates.slice(0, countMailsWithinLimit(candidates))
  for (const { mailId } of candidates.slice(mails.length)) unsent.add(mailId)
  const blocked = new Set(filtered.map(({ mailId }) => mailId))
  return {
    report: { ...report, filtered, mails: report.mails.filter(({ mailId }) => !blocked.has(mailId)).map((mail) => unsent.has(mail.mailId) ? { ...mail, state: 'unsent' } : mail) },
    mails,
  }
}

function changeMails(report: StoredReport, mailIds: ReadonlySet<string>, change: (mail: StoredMail) => StoredMail): StoredReport {
  return { ...report, mails: report.mails.map((mail) => mailIds.has(mail.mailId) ? change(mail) : mail) }
}

function idsOf(mails: readonly StoredMail[]): ReadonlySet<string> {
  return new Set(mails.map(({ mailId }) => mailId))
}

/** 真正发出去之前先记下来。之后不管软件怎么退出，重开时都知道这一批可能扣过费。 */
export function markSent(report: StoredReport, batch: readonly StoredMail[]): StoredReport {
  return changeMails(report, idsOf(batch), (mail) => ({ ...mail, state: 'sent' }))
}

function toStoredConclusion({ bucket, summary, quote, deadline, replies, scam }: MailConclusion, receivedAt: string): StoredConclusion {
  return {
    bucket, summary, quote, scam,
    deadline: deadline === null ? null : { text: deadline, date: resolveDeadline(deadline, new Date(receivedAt)) },
    replies: replies.map((label, index) => ({ optionId: `r${index + 1}`, label })),
  }
}

/** 这一次做完了。以前发过、结果不明的还在的话，那份就还不算整理好，要留着“重新分析”。 */
export function finishReport(report: StoredReport): StoredReport {
  return { ...report, status: report.mails.some(({ state }) => state === 'unknown') ? 'result-unknown' : 'ready' }
}

/** `conclusions` 跟 `batch` 一一对应。没有结论的列出来请客户自己看，不说成“无需处理”。 */
export function applyConclusions(report: StoredReport, batch: readonly StoredMail[], conclusions: readonly (MailConclusion | null)[]): StoredReport {
  const found = new Map(batch.map(({ mailId }, index) => [mailId, conclusions[index]] as const))
  return finishReport(changeMails(report, idsOf(batch), (mail) => {
    const conclusion = found.get(mail.mailId)
    return conclusion ? { ...mail, state: 'done', conclusion: toStoredConclusion(conclusion, mail.receivedAt) } : { ...mail, state: 'missed' }
  }))
}

export function resolveFailedStatus({ kind, reason }: MailModelFailure): MailReportStatus {
  if (kind === 'unknown') return 'result-unknown'
  if (reason === 'insufficient-balance') return 'insufficient-balance'
  if (reason === 'unavailable') return 'model-unavailable'
  // 对方明确拒绝、又不是这两样的，多半是太忙；没发出去的是本机或网络的问题。
  return kind === 'rejected' && reason === 'other' ? 'model-busy' : 'analysis-failed'
}

export function applyModelFailure(report: StoredReport, batch: readonly StoredMail[], failure: MailModelFailure): StoredReport {
  return { ...changeMails(report, idsOf(batch), (mail) => ({ ...mail, state: failure.kind === 'unknown' ? 'unknown' : 'waiting' })), status: resolveFailedStatus(failure) }
}

/** 重做的就是上次没有结果的那一批，不加新到的信。 */
export function listRerunMails(report: StoredReport): readonly StoredMail[] {
  return report.mails.filter(({ state }) => state === 'waiting' || state === 'unknown')
}

export function prepareRerun(report: StoredReport, family: MailAiFamily): StoredReport {
  return { ...report, status: 'running', aiFamily: family, mails: report.mails.map((mail) => mail.state === 'unknown' ? { ...mail, state: 'waiting' } : mail) }
}

/** 重开软件时看到没做完的：交出去过的结果不明，没交出去的只是没做完。两种都不自动再发。 */
export function recoverReport(report: StoredReport): StoredReport {
  if (report.status !== 'running') return report
  const sent = idsOf(report.mails.filter(({ state }) => state === 'sent'))
  return { ...changeMails(report, sent, (mail) => ({ ...mail, state: 'unknown' })), status: sent.size > 0 ? 'result-unknown' : 'analysis-failed' }
}

function settle(report: StoredReport): StoredReport {
  // 没有结果的信一封都不剩了，就不用再提示重新分析。
  const isStopped = report.status !== 'running' && report.status !== 'ready' && report.status !== 'mailbox-failed'
  return isStopped && listRerunMails(report).length === 0 ? { ...report, status: 'ready' } : report
}

/** 同一封信可能也在昨天那份里：今天整理好了，昨天那份跟着有结论，不让客户再花一次钱。没有变化就原样返回。 */
export function adoptConclusions(report: StoredReport, analyzed: StoredReport): StoredReport {
  const finished = new Map(analyzed.mails.filter(({ state }) => state === 'done').map((mail) => [mail.mailId, mail] as const))
  const adopted = idsOf(report.mails.filter((mail) => mail.state !== 'done' && finished.has(mail.mailId)))
  if (adopted.size === 0) return report
  return settle(changeMails(report, adopted, (mail) => ({ ...mail, state: 'done', conclusion: finished.get(mail.mailId)?.conclusion ?? null })))
}

export function listMailboxIds(reports: readonly StoredReport[], reminders: readonly StoredReminder[]): ReadonlySet<string> {
  return new Set([...reports.flatMap(({ mails, filtered, failedMailboxIds }) => [...[...mails, ...filtered].map(({ mailboxId }) => mailboxId), ...failedMailboxIds]), ...reminders.map(({ mailboxId }) => mailboxId)])
}

/** 断开邮箱：它的信从每份汇报里拿走，返回 null 是这份已经没有内容了。 */
export function removeMailbox(report: StoredReport, mailboxId: string): StoredReport | null {
  const others = <T extends { readonly mailboxId: string }>(items: readonly T[]) => items.filter((item) => item.mailboxId !== mailboxId)
  const skipped = Object.fromEntries(Object.entries(report.skipped).filter(([id]) => id !== mailboxId))
  const next = { ...report, mails: others(report.mails), filtered: others(report.filtered), skipped, failedMailboxIds: report.failedMailboxIds.filter((id) => id !== mailboxId) }
  if (next.mails.length + next.filtered.length + next.failedMailboxIds.length === 0) return null
  return settle(next)
}
