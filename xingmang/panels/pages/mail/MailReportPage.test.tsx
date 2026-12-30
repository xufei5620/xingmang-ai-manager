import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { MailReport } from '../../../core/mail-contract'
import { mailNow, mailState, quietReport, stoppedReport, todayReport } from '../../fixtures/mail'
import { MailReportPage } from './MailReportPage'
import { createReplyWorkStore } from './reply-work'
import type { MailActions, MailData } from './types'

const nothing = () => {}
const done = async () => ({ data: null })
const actions: MailActions = {
  connect: done, disconnect: done, openWebmail: nothing, copy: async () => true,
  setDailyTime: done, setAiFamily: nothing, setFiltered: nothing, setSenderBlocked: nothing, setKeywords: done,
  acceptAndStart: done, runNow: nothing, rerun: nothing, recharge: nothing, reloadReport: nothing, reloadMail: nothing,
  setDone: async () => null, setBucket: nothing, setImportant: async () => null, setReminder: done,
  draftReply: async () => ({ error: '' }), translate: async () => ({ error: '' }),
}
const empty: MailReport = {
  ...todayReport, receivedCount: 0, items: [], filtered: { verification: 0, bank: 0, medical: 0, payroll: 0, custom: 0 },
}

function draw(report: MailReport, state = mailState, mailId: string | null = null, change: Partial<MailData> = {}): string {
  const data = { state, now: mailNow, report, reportFailure: null, body: null, bodyFailure: null, disclosure: () => '', ...change }
  return renderToStaticMarkup(<MailReportPage data={data} report={report} mailId={mailId} actions={actions} replyWork={createReplyWorkStore()} onView={nothing} notify={nothing} />)
}

describe('MailReportPage marks', () => {
  it.each([null, 'o1'])('disables an ineligible sender with a visible reason before a click (%s)', (mailId) => {
    const other = todayReport.items.find((mail) => mail.mailId === 'o1')!
    const html = draw({ ...todayReport, items: [{ ...other, canMarkImportant: false }] }, mailState, mailId)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>标为重要<\/button>/)
    expect(html).toContain('>无有效发件地址<')
    expect(html).toContain(other.subject)
  })

  it.each([null, 'o1'])('keeps eligible and legacy senders available without inspecting display names (%s)', (mailId) => {
    const other = todayReport.items.find((mail) => mail.mailId === 'o1')!
    for (const item of [other, { ...other, canMarkImportant: true }]) {
      const html = draw({ ...todayReport, items: [item] }, mailState, mailId)
      expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>标为重要<\/button>/)
      expect(html).not.toContain('无有效发件地址')
    }
  })

  it('keeps the separate done action available when the sender cannot be marked', () => {
    const other = todayReport.items.find((mail) => mail.mailId === 'o1')!
    const html = draw({ ...todayReport, items: [{ ...other, needsLook: true, canMarkImportant: false }] }, mailState, 'o1')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>标为重要<\/button>/)
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>标为已处理<\/button>/)
  })

  it.each([null, 'o1'])('explains the missing address in the original view (%s)', (mailId) => {
    const message = '这封邮件没有发件地址，无法标记'
    const html = draw(todayReport, mailState, mailId, { markFailure: { reportId: todayReport.reportId, mailId: 'o1', message } })
    expect(html).toMatch(/role="alert"[^]*?这封邮件没有发件地址，无法标记/)
    expect(html).toContain(mailId ? '拉坯机年末最后三天' : '其他邮件')
  })

  it.each([['chen', '标为已回复'], ['rent', '标为已处理'], ['o1', '标为重要']] as const)('disables the pending mark for %s', (mailId, label) => {
    const html = draw(todayReport, mailState, mailId, { marking: new Set([mailId]) })
    expect(html).toMatch(new RegExp(`<button[^>]*disabled=""[^>]*>${label}</button>`))
  })

  it('disables only the corresponding item in the other mail list', () => {
    const html = draw(todayReport, mailState, null, { marking: new Set(['o1']) })
    expect(html.match(/<button[^>]*disabled=""[^>]*>标为重要<\/button>/g)).toHaveLength(1)
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>标为重要<\/button>/)
  })
})

describe('MailReportPage counts', () => {
  it('keeps the received count separate from skipped mail without assuming an order', () => {
    const html = draw({ ...todayReport, skippedCount: 4 })
    expect(html).toContain('23 封新邮件，3 封待回复')
    expect(html).toContain('另有 4 封未处理')
    expect(html).not.toMatch(/最新|更旧|无法确认收件日期/)
  })

  it('shows how many were skipped even when none could be received', () => {
    const html = draw({ ...empty, skippedCount: 6 })
    expect(html).toContain('6 封邮件未处理</h1>')
    expect(html).not.toMatch(/没有新邮件|最新的 0 封/)
  })

  it('counts uncertain dates within the skipped total, never as new mail', () => {
    const html = draw({ ...empty, skippedCount: 5, undatedCount: 2 })
    expect(html).toContain('5 封邮件未处理</h1>')
    expect(html).toContain('其中 2 封无法确认收件日期')
    expect(html).not.toContain('新邮件')
  })

  it('still explains uncertain dates alongside received mail', () => {
    const html = draw({ ...quietReport, skippedCount: 3, undatedCount: 3 })
    expect(html).toContain('14 封新邮件')
    expect(html).toContain('3 封无法确认收件日期')
    expect(html).not.toMatch(/无需处理|最新|更旧/)
  })

  it('reports yesterday’s outstanding count as a snapshot without asking to retry it', () => {
    for (const report of [quietReport, { ...empty, date: quietReport.date }]) {
      const html = draw({ ...report, skippedCount: 3, undatedCount: 2 })
      expect(html).toContain('当时')
      expect(html).toMatch(/3 封(邮件)?未处理/)
      expect(html).toContain('2 封无法确认收件日期')
      expect(html).not.toContain('重试')
    }
    expect(draw({ ...empty, skippedCount: 3, undatedCount: 2 })).toContain('可点“立即更新”重试')
  })

  it('does not ask for a retry in a historical report after the mailbox recovered', () => {
    const failed = { ...empty, status: 'mailbox-failed' as const, failedMailboxIds: ['box-qq'] }
    const html = draw({ ...failed, date: quietReport.date })
    expect(html).toContain('当时')
    expect(html).not.toMatch(/重试|重新连接后/)
    const offline = { ...mailState, mailboxes: mailState.mailboxes.map((box) => ({ ...box, health: 'unreachable' as const })) }
    expect(draw(failed, offline)).toContain('请检查网络后重试')
  })

  it('does not report a network failure for a mailbox already reconnected today', () => {
    const failed = { ...empty, status: 'mailbox-failed' as const, failedMailboxIds: ['box-qq'] }
    const html = draw(failed)
    expect(html).toContain('已重新连接')
    expect(html).not.toMatch(/请检查网络|重新连接后可查看|连接失败/)
    const catchingUp = draw(failed, { ...mailState, runningReportId: 'new-run' })
    expect(catchingUp).toContain('正在')
    expect(catchingUp).not.toContain('请检查网络')
  })

  it('keeps the count when all received tasks have been marked done', () => {
    const html = draw({ ...todayReport, skippedCount: 4, items: todayReport.items.map((mail) => ({ ...mail, done: true })) })
    expect(html).toContain('23 封新邮件')
    expect(html).toContain('另有 4 封未处理')
  })

  it('preserves normal, in-progress and failed reports', () => {
    expect(draw(empty)).toContain('没有新邮件')
    expect(draw(quietReport)).toContain('14 封新邮件，无需处理')
    const running = draw({ ...empty, status: 'running', phase: 'receiving', skippedCount: 5, undatedCount: 2 })
    expect(running).toContain('正在收取邮件')
    expect(running).not.toMatch(/未处理|无法确认收件日期/)
    expect(draw({ ...empty, status: 'mailbox-failed', skippedCount: 5 })).toContain('未能收取邮件')
    expect(draw({ ...stoppedReport, skippedCount: 5 })).toContain('已收取 23 封，尚未分析')
  })
})
