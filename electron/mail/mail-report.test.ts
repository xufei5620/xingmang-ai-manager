import { describe, expect, it } from 'vitest'
import { mailboxA, storedConclusion, storedMail, storedReport } from './mail-records.test-support'
import { buildMailBody, buildMailItem, buildReportSummary, buildReportView, canRemind, resolveRerun, sortReports } from './mail-report'

const now = new Date(2026, 11, 23, 9, 0)

function bucketOf(change: Parameters<typeof storedMail>[1]) {
  const { bucket, needsLook } = buildMailItem(storedMail('1', { state: 'done', ...change }), [], now)
  return [bucket, needsLook]
}

describe('where a mail is shown', () => {
  it('follows the conclusion when it can be proven', () => {
    expect(bucketOf({ conclusion: storedConclusion() })).toEqual(['reply', false])
    expect(bucketOf({ conclusion: storedConclusion({ bucket: 'due', deadline: { text: '周五', date: '2026-12-25' } }) })).toEqual(['due', false])
    expect(bucketOf({ conclusion: storedConclusion({ bucket: 'due' }) })).toEqual(['other', true])
  })

  it('never hides a mail that has no conclusion', () => {
    for (const state of ['missed', 'unsent', 'unknown'] as const) expect(bucketOf({ state }), state).toEqual(['other', true])
    for (const state of ['waiting', 'sent'] as const) expect(bucketOf({ state }), state).toEqual(['other', false])
  })

  it('keeps important people on top, but not a deadline, a scam or what the customer chose', () => {
    expect(bucketOf({ important: true, conclusion: storedConclusion({ bucket: 'other' }) })).toEqual(['reply', false])
    expect(bucketOf({ important: true, conclusion: storedConclusion({ bucket: 'due', deadline: { text: '周五', date: null } }) })).toEqual(['due', false])
    expect(bucketOf({ important: true, impersonation: '不是官方的', conclusion: storedConclusion() })).toEqual(['other', false])
    expect(bucketOf({ bucketOverride: 'reply', impersonation: '不是官方的', conclusion: storedConclusion() })).toEqual(['reply', false])
  })

  it('offers no way to answer a scam', () => {
    const item = buildMailItem(storedMail('1', { state: 'done', conclusion: storedConclusion({ scam: { quote: '请', reason: '催促' } }) }), [], now)
    expect(item).toMatchObject({ suspicious: true, replyOptions: [] })
  })
})

describe('reminders', () => {
  it('is offered from two days before a clear deadline', () => {
    const due = (date: string | null, change = {}) => canRemind(storedMail('1', { conclusion: storedConclusion({ deadline: { text: '期限', date } }), ...change }), now)
    expect([due('2026-12-23'), due('2026-12-24'), due('2026-12-25'), due(null), due('2026-12-25', { done: true })]).toEqual([false, false, true, false, false])
  })
})

describe('what leaves the main process', () => {
  const report = storedReport({
    status: 'ready', mails: [storedMail('1', { state: 'done', conclusion: storedConclusion() }), storedMail('2', { state: 'done', done: true, conclusion: storedConclusion() })],
    filtered: [{ mailId: 'mail-000009', mailboxId: mailboxA, reason: 'bank' }, { mailId: 'mail-000008', mailboxId: mailboxA, reason: 'verification' }], skipped: { [mailboxA]: 10 },
  })

  it.each([['', false], ['local-name', false], ['sender@example.test', true]] as const)('exposes only whether the sender can be marked, for %j', (senderAddress, allowed) => {
    const mail = storedMail('1', { senderAddress, senderName: '通讯简报' })
    const item = buildReportView({ ...report, mails: [mail] }, null, [], now).items[0]!
    expect(item.canMarkImportant).toBe(allowed)
    expect(item).not.toHaveProperty('senderAddress')
    if (senderAddress) expect(JSON.stringify(item)).not.toContain(senderAddress)
  })

  it('counts every mail once and names no address', () => {
    const view = buildReportView(report, null, [{ mailId: 'mail-000001', mailboxId: mailboxA, dueDate: '2026-12-30', summary: '报价' }], now)
    expect(view.undatedCount).toBe(0)
    expect(buildReportView({ ...report, undated: { [mailboxA]: 3 } }, null, [], now)).toMatchObject({ receivedCount: 4, skippedCount: 10, undatedCount: 3 })
    expect(view).toMatchObject({ receivedCount: 4, skippedCount: 10, filtered: { bank: 1, verification: 1, custom: 0 }, rerun: { kind: 'none' } })
    expect(view.items.map(({ reminder }) => reminder)).toEqual(['on', 'unavailable'])
    expect(JSON.stringify([view, buildReportSummary(report), buildMailBody(report.mails[0]!)])).not.toMatch(/chen@example|mail-000009|matched|checkedKeywords/)
    expect(buildReportSummary(report)).toEqual({ reportId: 'report-0001', date: '2026-12-23', status: 'ready', pendingReplyCount: 1, startedAt: report.createdAt, analyzedCount: report.mails.filter(({ conclusion }) => conclusion !== null).length })
  })

  it('exposes only the reply fields of the opened mail and none on a suspicious message', () => {
    const reply = { source: { instruction: '周五联系' }, parts: [{ kind: 'text' as const, text: '周五见' }], chineseMeaning: null }
    const mail = storedMail('1', { state: 'done', conclusion: storedConclusion(), drafts: [{ ...reply, key: 'custom:周五联系' }] })
    expect(buildMailBody(mail)).toHaveProperty('replyDrafts', [{ mailId: mail.mailId, ...reply }])
    expect(buildMailBody({ ...mail, impersonation: '来信地址不符' })).not.toHaveProperty('replyDrafts')
    expect(JSON.stringify(buildMailItem(mail, [], now))).not.toContain('周五联系')
  })

  it('allows doing it again only where that makes sense', () => {
    expect((['running', 'ready', 'mailbox-failed'] as const).map((status) => resolveRerun({ status, mails: [] }).kind)).toEqual(['none', 'none', 'none'])
    const mails = [storedMail('1')]
    expect(resolveRerun({ status: 'insufficient-balance', mails })).toEqual({ kind: 'same-model', mayHaveCharged: false })
    expect(resolveRerun({ status: 'result-unknown', mails })).toEqual({ kind: 'any-model', mayHaveCharged: true })
    // 早上那批结果不明，中午这次余额不足：重新分析会把两批一起发。
    expect(resolveRerun({ status: 'insufficient-balance', mails: [...mails, storedMail('2', { state: 'unknown' })] })).toEqual({ kind: 'same-model', mayHaveCharged: true })
  })

  it('puts the newest report first', () => {
    const reports = [storedReport({ reportId: 'report-a', date: '2026-12-22' }), storedReport({ reportId: 'report-b' }), storedReport({ reportId: 'report-c', createdAt: '2026-12-23T05:00:00.000Z' })]
    expect(sortReports(reports).map(({ reportId }) => reportId)).toEqual(['report-c', 'report-b', 'report-a'])
  })
})
