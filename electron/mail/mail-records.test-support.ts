import type { StoredConclusion, StoredMail, StoredReport } from './mail-records'
import type { MailRuleSettings } from './mail-rules'

export const mailboxA = 'mailbox-a'
export const mailboxB = 'mailbox-b'

export function storedMail(name: string, change: Partial<StoredMail> = {}): StoredMail {
  return {
    mailId: `mail-${name.padStart(6, '0')}`, mailboxId: mailboxA, providerId: 'qq', senderName: '陈越', senderAddress: 'chen@example.test', receivedAt: '2026-12-23T01:00:00.000Z', subject: `茶杯 ${name}`,
    text: '请在周五下班前提供报价。', truncated: false, linkCount: 0, matched: [], checkedKeywords: [], foreignLanguage: null, impersonation: null, state: 'waiting', conclusion: null, done: false, bucketOverride: null,
    important: false, drafts: [], translation: null, pendingRequests: [], ...change,
  }
}

export function storedConclusion(change: Partial<StoredConclusion> = {}): StoredConclusion {
  return { bucket: 'reply', summary: '需报价', quote: '请在周五下班前提供报价', deadline: null, replies: [{ optionId: 'r1', label: '可以' }], scam: null, ...change }
}

export function storedReport(change: Partial<StoredReport> = {}): StoredReport {
  return { reportId: 'report-0001', date: '2026-12-23', createdAt: '2026-12-23T01:00:00.000Z', status: 'running', mails: [], filtered: [], skipped: {}, failedMailboxIds: [], lateGeneratedAt: null, aiFamily: 'deepseek', ...change }
}

export function mailRules(change: Partial<MailRuleSettings> = {}): MailRuleSettings {
  return { filtered: { bank: true, medical: true, payroll: true }, blockedKeywords: [], isSenderBlocked: () => false, customRules: 'rules-1', ...change }
}
