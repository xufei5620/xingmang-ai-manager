import type { MailAiFamily, MailReportStatus } from '../ui-bridge/core/mail-contract'
import type { MailConnectionFailure } from './imap-session'
import { countMailsWithinLimit, type MailConclusion, type MailModelFailure } from './mail-ai'
import { resolveDeadline } from './mail-dates'
import type { StoredConclusion, StoredFilteredMail, StoredMail, StoredMailState, StoredRecheck, StoredReminder, StoredReport } from './mail-records'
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

export type KnownMail = StoredMail | StoredFilteredMail | StoredRecheck

/** 已经交给过 AI，钱可能花了。这样的信只有客户点了“重新分析”才能再发。 */
export function wasHandedOver(mail: KnownMail): boolean {
  return isKept(mail) ? mail.state !== 'waiting' && mail.state !== 'unsent' : mail.wasSent === true
}

/** 还没发给 AI 的裁过的信，加了关键词以后要重新下载全文查一遍。本来就下载不全的，再下一次也没用。 */
export function canReuseMail(mail: StoredMail, rules: MailRuleSettings): boolean {
  return wasHandedOver(mail) || mail.isPartial === true || reviewMail(mail, rules) !== 'unverifiable'
}

/** 有没有客户的关键词查不了，重新整理也查不了。 */
export function isUncheckable(mail: StoredMail, rules: MailRuleSettings): boolean {
  return reviewMail(mail, rules) === 'unverifiable' && canReuseMail(mail, rules)
}

/** 挡下来的信没留内容，规则放宽了就得重新下载；客户自己挡的说不准是哪一条，那一套变过就重新看。 */
export function canReuseFiltered({ reason, customRules }: StoredFilteredMail, rules: MailRuleSettings): boolean {
  if (reason === 'verification') return true
  return reason === 'custom' ? customRules === rules.customRules : rules.filtered[reason]
}

/** 只记编号、挡下来的原因和有没有发过，不留内容。 */
export function toFilteredMail(mail: StoredMail | Pick<StoredFilteredMail, 'mailId' | 'mailboxId'>, reason: MailBlockReason, rules: MailRuleSettings): StoredFilteredMail {
  const { mailId, mailboxId } = mail
  return { mailId, mailboxId, reason, ...(reason === 'custom' ? { customRules: rules.customRules } : {}), ...('state' in mail && wasHandedOver(mail) ? { wasSent: true as const } : {}) }
}

export interface MailboxOutcome {
  readonly mailboxId: string
  readonly failure: MailConnectionFailure | null
  readonly received: readonly (StoredMail | StoredFilteredMail)[]
  readonly knownIds: readonly string[]
  readonly skipped: number
  readonly undated?: number
  readonly retryMailIds?: readonly string[]
  readonly recheckIds?: ReadonlySet<string>
}

function isKept(mail: KnownMail): mail is StoredMail {
  return 'state' in mail
}

function byNewest(left: StoredMail, right: StoredMail): number {
  return right.receivedAt.localeCompare(left.receivedAt) || left.mailId.localeCompare(right.mailId)
}

/** 新的一份接着同一天那份往下写：收过的信一封不丢，结论、草稿、客户改过的都带过来。 */
export function mergeReceived(
  report: StoredReport, previous: StoredReport | null, outcomes: readonly MailboxOutcome[], findKnown: (mailId: string) => KnownMail | undefined, rules: MailRuleSettings,
  only?: ReadonlySet<string>,
): StoredReport {
  const merged = new Map<string, StoredMail | StoredFilteredMail>()
  const rechecks = new Map(previous?.rechecks?.map((mail) => [mail.mailId, mail]))
  for (const mail of [...previous?.mails ?? [], ...previous?.filtered ?? []]) merged.set(mail.mailId, mail)
  function priorMail(id: string): KnownMail | undefined {
    return merged.get(id) ?? rechecks.get(id) ?? findKnown(id)
  }
  for (const { knownIds, received, recheckIds } of outcomes) {
    for (const mailId of recheckIds ?? []) {
      const known = priorMail(mailId)
      if (!known) continue
      merged.delete(mailId)
      rechecks.set(mailId, { mailId, mailboxId: known.mailboxId, wasSent: wasHandedOver(known) })
    }
    for (const mailId of knownIds) {
      const known = findKnown(mailId)
      if (known && (isKept(known) || 'reason' in known)) {
        rechecks.delete(mailId)
        merged.set(mailId, known)
      }
    }
    for (const mail of received) {
      const known = priorMail(mail.mailId)
      rechecks.delete(mail.mailId)
      if (!known || !wasHandedOver(known)) merged.set(mail.mailId, mail)
      else if (isKept(known)) merged.set(mail.mailId, known)
      // 发过以后被挡下、规则又放宽了重新下载回来的：钱可能已经花过了，不能当成新信自动再发。
      else merged.set(mail.mailId, isKept(mail) ? { ...mail, state: 'unknown' } : { ...mail, wasSent: true })
    }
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
    else mails.push(mail.state === 'unsent' && !only ? { ...mail, state: 'waiting' } : mail)
  }
  const failed = previous?.failedMailboxIds.filter((id) => only && !only.has(id)) ?? []
  for (const { mailboxId, failure } of outcomes) if (failure !== null) failed.push(mailboxId)
  function counts(key: 'skipped' | 'undated'): Record<string, number> {
    const result: Record<string, number> = {}
    if (only) for (const [id, amount] of Object.entries(previous?.[key] ?? {})) if (!only.has(id)) result[id] = amount
    for (const outcome of outcomes) {
      const { mailboxId, failure } = outcome
      const amount = failure === null || outcome.skipped > 0 ? outcome[key] : previous?.[key]?.[mailboxId]
      if (amount) result[mailboxId] = amount
    }
    return result
  }
  return {
    ...report, mails: mails.sort(byNewest), filtered, failedMailboxIds: failed,
    ...(rechecks.size ? { rechecks: [...rechecks.values()] } : {}),
    skipped: counts('skipped'), undated: counts('undated'),
  }
}

export interface MailBatch {
  readonly report: StoredReport
  readonly mails: readonly StoredMail[]
}

/**
 * 挑这次要发的，从新到旧。规则刚收紧的当场挡下，超出一天字数的不发，请客户自己看。
 * 结果不明的只有客户点了“重新分析”（`isRerun`）才挑进来；这次没轮到的照旧是结果不明，不能变成没发过，
 * 不然下一次整理会不打招呼地再花一次钱。`only` 是这次只许发的那几封。
 */
export function selectBatch(report: StoredReport, rules: MailRuleSettings, isRerun = false, only?: ReadonlySet<string>): MailBatch {
  const filtered = [...report.filtered]
  const candidates: StoredMail[] = []
  const unsent = new Set<string>()
  for (const mail of report.mails) {
    if (only && !only.has(mail.mailId)) continue
    if (mail.state !== 'waiting' && !(isRerun && mail.state === 'unknown')) continue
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
    report: { ...report, filtered, mails: report.mails.filter(({ mailId }) => !blocked.has(mailId)).map((mail) => unsent.has(mail.mailId) && mail.state === 'waiting' ? { ...mail, state: 'unsent' } : mail) },
    mails,
  }
}

function changeMails(report: StoredReport, mailIds: ReadonlySet<string>, change: (mail: StoredMail) => StoredMail): StoredReport {
  return { ...report, mails: report.mails.map((mail) => mailIds.has(mail.mailId) ? change(mail) : mail) }
}

/**
 * 有一批在等客户点“重新分析”时，后来补到的信另放着（未分析），点重试只交原来那一批。混在一起会多花钱，
 * 补到的多了还会把原来那几封挤出一天的字数。`analyzing` 是这次马上要发的，不放到一边。
 */
export function setAsideNew(report: StoredReport, previous: StoredReport, analyzing?: ReadonlySet<string>): StoredReport {
  const kept = new Set([...previous.mails, ...previous.rechecks ?? []].map(({ mailId }) => mailId))
  return { ...report, mails: report.mails.map((mail) => mail.state === 'waiting' && !kept.has(mail.mailId) && !analyzing?.has(mail.mailId) ? { ...mail, state: 'unsent' } : mail) }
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
  if (reason === 'insufficient-balance' || reason === 'subscription-limit') return reason
  if (reason === 'unavailable') return 'model-unavailable'
  // 服务端明确拒绝但没说原因的，多半是太忙。没发出去的是本机或网络的问题。
  return kind === 'rejected' && reason === 'other' ? 'model-busy' : 'analysis-failed'
}

/** `batch` 是挑出来时的样子。这次肯定没扣费的，回到这次以前的状态：以前结果不明的还是不明。 */
export function applyModelFailure(report: StoredReport, batch: readonly StoredMail[], failure: MailModelFailure): StoredReport {
  const before = new Map(batch.map(({ mailId, state }) => [mailId, state] as const))
  return settle({ ...changeMails(report, idsOf(batch), (mail) => ({ ...mail, state: failure.kind === 'unknown' ? 'unknown' : before.get(mail.mailId) ?? mail.state })), status: resolveFailedStatus(failure) })
}

/** 重做的就是上次没有结果的那一批，不加新到的信。 */
export function listRerunMails(report: StoredReport): readonly StoredMail[] {
  return report.mails.filter(({ state }) => state === 'waiting' || state === 'unknown')
}

/** 每封信是什么状态先不动：真正交出去的那一刻才改，中间软件退出了也还认得出哪些可能扣过费。 */
export function prepareRerun(report: StoredReport, family: MailAiFamily): StoredReport {
  return { ...report, status: 'running', aiFamily: family }
}

/** 重开软件时看到没做完的：交出去过的结果不明，没交出去的只是没做完。两种都不自动再发。 */
export function recoverReport(report: StoredReport): StoredReport {
  if (report.status !== 'running') return report
  const mails = report.mails.map((mail): StoredMail => mail.state === 'sent' ? { ...mail, state: 'unknown' } : mail)
  return { ...report, mails, status: mails.some(({ state }) => state === 'unknown') ? 'result-unknown' : 'analysis-failed' }
}

function settle(report: StoredReport): StoredReport {
  // 没有结果的信一封都不剩了，就不用再提示重新分析。
  const isStopped = report.status !== 'running' && report.status !== 'ready' && report.status !== 'mailbox-failed'
  return isStopped && listRerunMails(report).length === 0 ? { ...report, status: 'ready' } : report
}

const progress: Readonly<Record<StoredMailState, number>> = { waiting: 0, unsent: 0, sent: 1, unknown: 1, missed: 2, done: 3 }

/**
 * 同一封信可能也在昨天那份里。今天整理好了，昨天那份跟着有结论；今天发了没结果，昨天那份也要说可能已经扣过费，
 * 不然在昨天那份里点“重新分析”就没有提醒。只往前走，没有变化就原样返回。
 */
export function adoptOutcomes(report: StoredReport, analyzed: StoredReport): StoredReport {
  const known = new Map(analyzed.mails.map((mail) => [mail.mailId, mail] as const))
  let isChanged = false
  const mails = report.mails.map((mail) => {
    const other = known.get(mail.mailId)
    if (!other || progress[other.state] <= progress[mail.state]) return mail
    isChanged = true
    return { ...mail, state: other.state, conclusion: other.conclusion }
  })
  function rememberHandover<T extends StoredFilteredMail | StoredRecheck>(mail: T): T {
    const other = known.get(mail.mailId)
    if (mail.wasSent || !other || !wasHandedOver(other)) return mail
    isChanged = true
    return { ...mail, wasSent: true as const }
  }
  const filtered = report.filtered.map(rememberHandover)
  const rechecks = report.rechecks?.map(rememberHandover)
  if (!isChanged) return report
  const next = { ...report, mails, filtered, rechecks }
  return next.status === 'ready' ? finishReport(next) : settle(next)
}

export function listMailboxIds(reports: readonly StoredReport[], reminders: readonly StoredReminder[]): ReadonlySet<string> {
  const ids = reports.flatMap(({ mails, filtered, rechecks, failedMailboxIds, skipped }) => [
    ...[...mails, ...filtered, ...rechecks ?? []].map(({ mailboxId }) => mailboxId), ...failedMailboxIds, ...Object.keys(skipped),
  ])
  return new Set([...ids, ...reminders.map(({ mailboxId }) => mailboxId)])
}

/** 断开邮箱：它的信从每份汇报里拿走。剩下的可能是空的，见 isEmptyReport。 */
export function removeMailbox(report: StoredReport, mailboxId: string): StoredReport {
  const others = <T extends { readonly mailboxId: string }>(items: readonly T[]) => items.filter((item) => item.mailboxId !== mailboxId)
  const { [mailboxId]: _skipped, ...skipped } = report.skipped
  const { [mailboxId]: _undated, ...undated } = report.undated ?? {}
  return settle({ ...report, mails: others(report.mails), filtered: others(report.filtered), rechecks: report.rechecks && others(report.rechecks), skipped, undated, failedMailboxIds: report.failedMailboxIds.filter((id) => id !== mailboxId) })
}

export function isEmptyReport({ mails, filtered, rechecks, failedMailboxIds, skipped }: StoredReport): boolean {
  return mails.length + filtered.length + (rechecks?.length ?? 0) + failedMailboxIds.length === 0 && !Object.values(skipped).some((amount) => amount > 0)
}
