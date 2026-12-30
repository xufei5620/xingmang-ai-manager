import type { SourceMessage } from '../message-center/types'
import type { MailProviderId, MailReportStatus } from '../ui-bridge/core/mail-contract'
import type { DeliveredReminder, StoredProfile, StoredReport } from './mail-records'
import { buildReportSummary, isSuspicious, needsLook, sortReports } from './mail-report'
import { mailProviders } from './providers'

/** 消息中心要的几样。发件人、标题、正文和邮箱地址都不在里面。 */
export interface MailNotices {
  /** 被远程停用了：客户点进去什么也做不了，等客户处理的先不催，恢复以后再说。 */
  readonly isOff: boolean
  readonly settingsLost: boolean
  readonly reminders?: readonly Pick<DeliveredReminder, 'mailId' | 'dueDate' | 'at'>[]
  readonly readIssue?: 'records-unavailable' | 'storage-unavailable'
  readonly failing: readonly { readonly mailboxId: string; readonly providerId: MailProviderId; readonly needsCredential: boolean; readonly serviceOff?: boolean; readonly since: string | null }[]
  /** 每天一份，新的在前，正在整理的不在里面。 */
  readonly reports: readonly {
    readonly reportId: string
    readonly date: string
    readonly status: MailReportStatus
    readonly pendingReplyCount: number
    readonly needsLookCount: number
    readonly isLatest: boolean
    readonly needsAttention?: boolean
    readonly at: string
  }[]
}

export function buildNotices({ mailboxes }: Pick<StoredProfile, 'mailboxes'>, settingsLost: boolean, stored: readonly StoredReport[], isOff: boolean, delivered: readonly DeliveredReminder[]): MailNotices {
  const days = new Set<string>()
  const sorted = sortReports(stored)
  // 新一天一封也没收到，不代表上一次被拒的分析已经做完。新一份正在整理时仍等结果。
  const lastAnalysis = sorted.find(({ status, mails }) => status !== 'mailbox-failed' && (status !== 'ready' || mails.length > 0))
  return {
    isOff,
    settingsLost,
    reminders: delivered.map(({ mailId, dueDate, at }) => ({ mailId, dueDate, at })),
    failing: mailboxes.flatMap(({ mailboxId, providerId, health, serviceOff, failingSince }) => (
      health === 'ok' ? [] : [{ mailboxId, providerId, needsCredential: health === 'credential-invalid', serviceOff, since: failingSince ?? null }]
    )),
    reports: sorted.flatMap((report) => {
      if (report.status === 'running' || days.has(report.date)) return []
      days.add(report.date)
      const needsLookCount = report.mails.filter((mail) => !mail.done && needsLook(mail) && !isSuspicious(mail)).length
      return [{ ...buildReportSummary(report), needsLookCount, isLatest: report === sorted[0], needsAttention: report === lastAnalysis, at: report.rerunAt ?? report.createdAt }]
    }),
  }
}

/** 停下来等客户的几种。邮箱没连上的，下面按邮箱单独说。 */
const stoppedDetails: Readonly<Partial<Record<MailReportStatus, string>>> = {
  'insufficient-balance': '余额不足，汇报未完成',
  'subscription-limit': '订阅额度暂不可用，汇报未完成',
  'model-unavailable': '所选模型暂时无法使用，汇报未完成',
  'model-busy': '服务繁忙，汇报未完成',
  'result-unknown': '未收到分析结果，汇报未完成',
  'analysis-failed': '汇报未完成',
}

export function buildMailMessages({ isOff, settingsLost, readIssue, failing, reports, reminders = [] }: MailNotices): readonly SourceMessage[] {
  const shared = { title: '邮件汇报', target: { kind: 'page', page: 'mail' } } as const
  const messages: readonly SourceMessage[] = [
    ...reminders.map(({ mailId, dueDate, at }): SourceMessage => {
      const [, month, day] = dueDate.split('-')
      // 只在邮件页展示摘要。到期的系统提醒由邮件服务发，消息中心不再发第二次。
      return {
        target: { kind: 'page', page: 'mail', reminderId: mailId },
        key: `reminder:${mailId}:${dueDate}`, title: '邮件提醒', category: 'waiting', at, quiet: true,
        detail: `有一封邮件的截止日期是 ${Number(month)} 月 ${Number(day)} 日`,
      }
    }),
    ...(readIssue ? [{
      ...shared, key: readIssue, category: 'waiting' as const, at: null,
      detail: readIssue === 'storage-unavailable'
        ? '系统暂时无法解锁邮箱设置，请恢复系统加密后重启星芒'
        : '邮件记录读取失败，自动整理已暂停，请检查本机存储后重试',
    }] : []),
    ...(settingsLost ? [{ ...shared, key: 'settings-lost', category: 'waiting' as const, detail: '邮箱设置无法读取，请重新连接邮箱', at: null }] : []),
    ...failing.map(({ mailboxId, providerId, needsCredential, serviceOff, since }): SourceMessage => {
      const { name, credentialName } = mailProviders[providerId]
      const reason = serviceOff ? 'service-off' : needsCredential ? 'credential' : 'unreachable'
      return {
        ...shared, key: `mailbox:${mailboxId}:${reason}:${since ?? ''}`, category: 'waiting', at: since,
        detail: serviceOff ? `请在${name}网页版开启收信服务后重新连接`
          : needsCredential ? `${name}的${credentialName}已失效，请重新连接` : `${name}连接失败，请检查网络`,
      }
    }),
    ...reports.flatMap(({ reportId, date, status, pendingReplyCount, needsLookCount, isLatest, needsAttention, at }): SourceMessage[] => {
      // 同一天重新整理过的还是这一天的那一条，读过就不再算新的。
      if (status === 'ready') {
        const replies = pendingReplyCount > 0 ? `，${pendingReplyCount} 封待回复` : ''
        const look = needsLookCount > 0 ? `，${needsLookCount} 封请查看原文` : ''
        return [{
          ...shared, key: `report:${date}`, category: 'task', detail: `汇报已生成${replies}${look}`, at,
          ...(isLatest && !isOff && { mailPendingReplyCount: pendingReplyCount }),
        }]
      }
      const detail = stoppedDetails[status]
      return detail && (isLatest || needsAttention) ? [{ ...shared, key: `stopped:${reportId}:${status}:${at}`, category: 'waiting', detail, at }] : []
    }),
  ]
  return isOff ? messages.filter(({ category }) => category !== 'waiting') : messages
}
