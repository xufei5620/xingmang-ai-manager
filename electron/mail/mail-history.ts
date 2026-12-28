import { createHash } from 'node:crypto'
import { localDay } from './mail-dates'
import { MAX_DRAFTS, type StoredHandover, type StoredMail, type StoredMailEdit, type StoredMailHistory, type StoredReport } from './mail-records'
import { finishReport, wasHandedOver } from './mail-run'

export const REPORT_DAYS = 7
const HANDOVER_DAYS = 60
export const emptyMailHistory: StoredMailHistory = { version: 1, handovers: [], edits: [] }

function fingerprint(mail: StoredMail): string {
  return createHash('sha256').update(JSON.stringify([mail.senderAddress, mail.subject, mail.text, mail.truncated])).digest('hex')
}

function toEdit(mail: StoredMail, day: number): StoredMailEdit {
  const { mailId, mailboxId, done, bucketOverride, important, drafts, translation, pendingRequests } = mail
  return { mailId, mailboxId, day, fingerprint: fingerprint(mail), done, bucketOverride, important, drafts, translation, pendingRequests }
}

/** 回答已写进汇报、独立记录只存到发出那一步时，只补上对应的结果，不拿旧标记覆盖新操作。 */
function completePending(edit: StoredMailEdit, mail: StoredMail): StoredMailEdit {
  if (!edit.pendingRequests.length || edit.fingerprint !== fingerprint(mail)) return edit
  const drafts = mail.drafts.filter(({ key }) => edit.pendingRequests.includes(key))
  const translation = edit.pendingRequests.includes('translate') && mail.translation ? mail.translation : edit.translation
  if (!drafts.length && translation === edit.translation) return edit
  const resolved = new Set(drafts.map(({ key }) => key))
  if (translation) resolved.add('translate')
  return {
    ...edit, translation,
    drafts: [...edit.drafts.filter(({ key }) => !resolved.has(key)), ...drafts].slice(-MAX_DRAFTS),
    pendingRequests: edit.pendingRequests.filter((key) => !resolved.has(key)),
  }
}

export function trimHistory(history: StoredMailHistory, today: number): StoredMailHistory {
  const handovers = history.handovers.filter(({ day }) => today - day < HANDOVER_DAYS)
  const edits = history.edits.filter(({ day }) => today - day < REPORT_DAYS)
  return handovers.length === history.handovers.length && edits.length === history.edits.length ? history : { version: 1, handovers, edits }
}

/** 也处理回退旧版期间新分析的信。只补缺口，不因为换了一份汇报就重算保留期。 */
export function importHistory(history: StoredMailHistory, newestFirst: readonly StoredReport[], today: number): StoredMailHistory {
  const sent = new Map(history.handovers.map((entry) => [entry.mailId, entry]))
  const edits = new Map(history.edits.map((entry) => [entry.mailId, entry]))
  let changed = false
  for (const report of newestFirst) {
    const day = localDay(new Date(report.rerunAt ?? report.createdAt))
    for (const mail of [...report.mails, ...report.filtered, ...report.rechecks ?? []]) {
      const { mailId, mailboxId } = mail
      if (wasHandedOver(mail) && sent.get(mailId)?.status !== 'sent') {
        sent.set(mailId, { mailId, mailboxId, day, status: 'sent' })
        changed = true
      }
      if (!('state' in mail)) continue
      const edit = edits.get(mailId)
      if (!edit && !(mail.done || mail.bucketOverride || mail.important || mail.drafts.length || mail.translation || mail.pendingRequests.length)) continue
      const next = edit ? completePending(edit, mail) : toEdit(mail, day)
      if (next !== edit) {
        edits.set(mailId, next)
        changed = true
      }
    }
  }
  return trimHistory(changed ? { version: 1, handovers: [...sent.values()], edits: [...edits.values()] } : history, today)
}

/** 拒绝的是本次请求，不能替上次结果不明的那次解除保护。 */
export function recordHandover(history: StoredMailHistory, batch: readonly StoredMail[], today: number, status: 'sent' | 'not-charged'): StoredMailHistory {
  const sent = new Map(history.handovers.map((entry) => [entry.mailId, entry]))
  for (const mail of batch) {
    if (status === 'not-charged' && wasHandedOver(mail)) continue
    const { mailId, mailboxId } = mail
    sent.set(mailId, { mailId, mailboxId, day: Math.max(today, sent.get(mailId)?.day ?? today), status })
  }
  return { ...history, handovers: [...sent.values()] }
}

/** 主动断开会删掉这个邮箱的内容。只有明确重新连接后手动整理才可重新分析，续授权和断网不走这里。 */
export function disconnectHistory(history: StoredMailHistory, gone: ReadonlySet<string> | 'all'): StoredMailHistory {
  const edits = history.edits.filter(({ mailboxId }) => gone !== 'all' && !gone.has(mailboxId))
  const handovers = history.handovers.map((entry): StoredHandover =>
    (gone === 'all' || gone.has(entry.mailboxId)) && entry.status === 'sent' ? { ...entry, status: 'disconnected' } : entry)
  return { ...history, handovers, edits }
}

export function rememberEdit(history: StoredMailHistory, mail: StoredMail, today: number): StoredMailHistory {
  return { ...history, edits: [...history.edits.filter(({ mailId }) => mailId !== mail.mailId), toEdit(mail, today)] }
}

export function applyEdit(mail: StoredMail, edit: StoredMailEdit | undefined): StoredMail {
  if (!edit || mail.mailId !== edit.mailId || mail.mailboxId !== edit.mailboxId) return mail
  const { done, bucketOverride, important, drafts, translation, pendingRequests } = edit
  // 备用正文和原正文可能不同。客户的操作跟着信走，生成的内容只跟着当时读到的那一份走。
  if (fingerprint(mail) !== edit.fingerprint) return { ...mail, done, bucketOverride, important }
  return { ...mail, done, bucketOverride, important, drafts, translation, pendingRequests }
}

/** 内容和过滤结果仍来自本轮收信。交接记录只会阻止自动发送，不会让被挡下的邮件进入候选。 */
export function restoreHistory(report: StoredReport, history: StoredMailHistory, manual = false): StoredReport {
  const sent = new Set(history.handovers.filter(({ status }) => status === 'sent' || (!manual && status === 'disconnected')).map(({ mailId }) => mailId))
  const edits = new Map(history.edits.map((entry) => [entry.mailId, entry]))
  const mails = report.mails.map((item): StoredMail => {
    const mail = applyEdit(item, edits.get(item.mailId))
    return sent.has(mail.mailId) && !wasHandedOver(mail) ? { ...mail, state: 'unknown' } : mail
  })
  const filtered = report.filtered.map((mail) => sent.has(mail.mailId) ? { ...mail, wasSent: true as const } : mail)
  const rechecks = report.rechecks?.map((mail) => sent.has(mail.mailId) ? { ...mail, wasSent: true } : mail)
  const restored = { ...report, mails, filtered, rechecks }
  return report.status === 'ready' ? finishReport(restored) : restored
}
