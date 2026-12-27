import type { SourceMessage } from '../message-center/types'
import type { MailProviderId, MailReportStatus } from '../ui-bridge/core/mail-contract'
import type { StoredProfile, StoredReport } from './mail-records'
import { buildReportSummary, sortReports } from './mail-report'
import { mailProviders } from './providers'

/** 消息中心要的几样。发件人、标题、正文和邮箱地址都不在里面。 */
export interface MailNotices {
  readonly settingsLost: boolean
  readonly failing: readonly { readonly mailboxId: string; readonly providerId: MailProviderId; readonly needsCredential: boolean; readonly since: string | null }[]
  /** 每天一份，新的在前，正在整理的不算。 */
  readonly reports: readonly { readonly reportId: string; readonly date: string; readonly status: MailReportStatus; readonly pendingReplyCount: number; readonly at: string }[]
}

export function buildNotices({ mailboxes }: Pick<StoredProfile, 'mailboxes'>, settingsLost: boolean, stored: readonly StoredReport[]): MailNotices {
  const days = new Set<string>()
  return {
    settingsLost,
    failing: mailboxes.flatMap(({ mailboxId, providerId, health, failingSince }) => (
      health === 'ok' ? [] : [{ mailboxId, providerId, needsCredential: health === 'credential-invalid', since: failingSince ?? null }]
    )),
    reports: sortReports(stored).flatMap((report) => {
      if (report.status === 'running' || days.has(report.date)) return []
      days.add(report.date)
      return [{ ...buildReportSummary(report), at: report.rerunAt ?? report.createdAt }]
    }),
  }
}

/** 停下来等客户的几种。邮箱没连上的，下面按邮箱单独说。 */
const stoppedDetails: Readonly<Partial<Record<MailReportStatus, string>>> = {
  'insufficient-balance': '余额不足，汇报未完成',
  'model-unavailable': '所选模型暂时无法使用，汇报未完成',
  'model-busy': '服务繁忙，汇报未完成',
  'result-unknown': '未收到分析结果，汇报未完成',
  'analysis-failed': '汇报未完成',
}

export function buildMailMessages({ settingsLost, failing, reports }: MailNotices): readonly SourceMessage[] {
  const shared = { title: '邮件汇报', target: { kind: 'page', page: 'mail' } } as const
  return [
    ...(settingsLost ? [{ ...shared, key: 'settings-lost', category: 'waiting' as const, detail: '邮箱设置无法读取，请重新连接邮箱', at: null }] : []),
    ...failing.map(({ mailboxId, providerId, needsCredential, since }): SourceMessage => {
      const { name, credentialName } = mailProviders[providerId]
      return {
        ...shared, key: `mailbox:${mailboxId}:${needsCredential ? 'credential' : 'unreachable'}:${since ?? ''}`, category: 'waiting',
        detail: needsCredential ? `${name}的${credentialName}已失效，请重新连接` : `${name}连接失败，请检查网络`, at: since,
      }
    }),
    ...reports.flatMap(({ reportId, date, status, pendingReplyCount, at }, index): SourceMessage[] => {
      // 同一天重新整理过的还是这一天的那一条，读过就不再算新的。
      if (status === 'ready') return [{ ...shared, key: `report:${date}`, category: 'task', detail: pendingReplyCount > 0 ? `汇报已生成，${pendingReplyCount} 封待回复` : '汇报已生成', at }]
      const detail = stoppedDetails[status]
      // 只催最近的那一份：有了新的，以前没做完的就不用处理了。
      return detail && index === 0 ? [{ ...shared, key: `stopped:${reportId}:${status}:${at}`, category: 'waiting', detail, at }] : []
    }),
  ]
}
