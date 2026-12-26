import { describe, expect, it } from 'vitest'
import { mailboxA, mailboxB, mailRules, storedConclusion, storedMail, storedReport } from './mail-records.test-support'
import {
  adoptConclusions, applyConclusions, applyModelFailure, canReuseFiltered, canReuseMail, listRerunMails, markSent, mergeReceived, prepareRerun, recoverReport, removeMailbox, resolveFailedStatus, reviewMail, selectBatch,
} from './mail-run'

const bankOff = mailRules({ filtered: { bank: false, medical: true, payroll: true } })

function outcome(change: Partial<Parameters<typeof mergeReceived>[2][number]> = {}) {
  return { mailboxId: mailboxA, failure: null, received: [], knownIds: [], skipped: 0, ...change }
}

describe('checking the rules again before sending', () => {
  it('uses the kinds found in the whole mail, not only in what was kept', () => {
    const cut = storedMail('1', { truncated: true, matched: ['bank'] })
    expect(reviewMail(cut, mailRules())).toBe('bank')
    expect(reviewMail(cut, bankOff)).toBe('allowed')
  })

  it('cannot vouch for a cut mail once a word was added', () => {
    const cut = storedMail('1', { truncated: true, checkedKeywords: ['离婚'] })
    expect(reviewMail(cut, mailRules({ blockedKeywords: ['离婚'] }))).toBe('allowed')
    expect(reviewMail(cut, mailRules({ blockedKeywords: ['离婚', '官司'] }))).toBe('unverifiable')
    expect(reviewMail({ ...cut, truncated: false }, mailRules({ blockedKeywords: ['官司'] }))).toBe('allowed')
  })

  it('downloads a mail again only when that could change something', () => {
    const rules = mailRules({ blockedKeywords: ['官司'] })
    const cut = storedMail('1', { truncated: true })
    expect(canReuseMail(cut, rules)).toBe(false)
    expect(canReuseMail({ ...cut, state: 'done' }, rules)).toBe(true)
    const filtered = { mailId: 'mail-000001', mailboxId: mailboxA }
    expect(canReuseFiltered({ ...filtered, reason: 'verification' }, bankOff)).toBe(true)
    expect(canReuseFiltered({ ...filtered, reason: 'bank' }, bankOff)).toBe(false)
    expect(canReuseFiltered({ ...filtered, reason: 'medical' }, bankOff)).toBe(true)
    // 客户自己定的规则是同一套就不再下，换过了才重新看；没记着是哪一套的也重新看。
    expect(canReuseFiltered({ ...filtered, reason: 'custom', customRules: 'rules-1' }, bankOff)).toBe(true)
    expect(canReuseFiltered({ ...filtered, reason: 'custom', customRules: 'rules-1' }, mailRules({ customRules: 'rules-2' }))).toBe(false)
    expect(canReuseFiltered({ ...filtered, reason: 'custom' }, bankOff)).toBe(false)
  })
})

describe('putting a day together', () => {
  it('keeps what was there, adds what is new and drops nothing', () => {
    const answered = storedMail('1', { state: 'done', conclusion: storedConclusion(), done: true })
    const previous = storedReport({ mails: [answered, storedMail('2', { state: 'unknown' })], filtered: [{ mailId: 'mail-000003', mailboxId: mailboxA, reason: 'bank' }] })
    const yesterday = storedMail('4', { state: 'done', receivedAt: '2026-12-22T01:00:00.000Z' })
    const merged = mergeReceived(storedReport({ reportId: 'report-0002' }), previous, [outcome({ knownIds: [answered.mailId, yesterday.mailId], received: [storedMail('5', { receivedAt: '2026-12-23T02:00:00.000Z' })] })], (mailId) => mailId === yesterday.mailId ? yesterday : undefined, mailRules())
    expect(merged.reportId).toBe('report-0002')
    expect(merged.mails.map(({ subject, state }) => [subject, state])).toEqual([['茶杯 5', 'waiting'], ['茶杯 1', 'done'], ['茶杯 2', 'unknown'], ['茶杯 4', 'done']])
    expect(merged.mails[1]).toEqual(answered)
    expect(merged.filtered).toHaveLength(1)
  })

  it('takes out what a stricter rule now covers and takes back what a looser one allows', () => {
    const previous = storedReport({ mails: [storedMail('1', { matched: ['bank'], state: 'done' })], filtered: [{ mailId: 'mail-000002', mailboxId: mailboxA, reason: 'custom' }] })
    const merged = mergeReceived(storedReport(), previous, [outcome({ received: [storedMail('2')] })], () => undefined, mailRules())
    expect(merged.filtered).toEqual([{ mailId: 'mail-000001', mailboxId: mailboxA, reason: 'bank' }])
    expect(merged.mails.map(({ mailId }) => mailId)).toEqual(['mail-000002'])
  })

  it('remembers how many a failed mailbox had left out before', () => {
    const previous = storedReport({ skipped: { [mailboxA]: 3, [mailboxB]: 4 } })
    const merged = mergeReceived(storedReport(), previous, [outcome({ failure: 'unreachable' }), outcome({ mailboxId: mailboxB, skipped: 0 })], () => undefined, mailRules())
    expect(merged).toMatchObject({ skipped: { [mailboxA]: 3 }, failedMailboxIds: [mailboxA] })
  })

  it('gives mail left over yesterday another try', () => {
    const merged = mergeReceived(storedReport(), storedReport({ mails: [storedMail('1', { state: 'unsent' })] }), [outcome()], () => undefined, mailRules())
    expect(merged.mails[0]!.state).toBe('waiting')
  })
})

describe('choosing what to send', () => {
  it('sends waiting mail only, newest first', () => {
    const report = storedReport({ mails: [storedMail('1', { receivedAt: '2026-12-23T01:00:00.000Z' }), storedMail('2', { receivedAt: '2026-12-23T03:00:00.000Z' }), storedMail('3', { state: 'missed' }), storedMail('4', { state: 'unknown' }), storedMail('5', { state: 'done' })] })
    expect(selectBatch(report, mailRules()).mails.map(({ mailId }) => mailId)).toEqual(['mail-000002', 'mail-000001'])
  })

  it('takes blocked mail out and asks the customer to read what cannot be checked', () => {
    const report = storedReport({ mails: [storedMail('1', { subject: '官司' }), storedMail('2', { truncated: true }), storedMail('3')] })
    const batch = selectBatch(report, mailRules({ blockedKeywords: ['官司'] }))
    expect(batch.mails.map(({ mailId }) => mailId)).toEqual(['mail-000003'])
    expect(batch.report.filtered).toEqual([{ mailId: 'mail-000001', mailboxId: mailboxA, reason: 'custom', customRules: 'rules-1' }])
    expect(batch.report.mails.map(({ state }) => state)).toEqual(['unsent', 'waiting'])
  })

  it('leaves the oldest out when there is too much for one request', () => {
    const mails = Array.from({ length: 60 }, (_value, index) => storedMail(String(index), { text: '字'.repeat(4_000), receivedAt: new Date(Date.UTC(2026, 11, 23, 0, index)).toISOString() }))
    const batch = selectBatch(storedReport({ mails }), mailRules())
    expect(batch.mails.length).toBeGreaterThan(10)
    expect(batch.mails.length).toBeLessThan(60)
    const unsent = batch.report.mails.filter(({ state }) => state === 'unsent')
    expect(unsent).toHaveLength(60 - batch.mails.length)
    expect(unsent.every(({ receivedAt }) => receivedAt < batch.mails.at(-1)!.receivedAt)).toBe(true)
  })
})

describe('writing down the result', () => {
  const batch = [storedMail('1'), storedMail('2')]
  const report = storedReport({ mails: [...batch, storedMail('3', { state: 'done', conclusion: storedConclusion() })] })

  it('marks what it could not conclude instead of leaving it out', () => {
    const { mails, status } = applyConclusions(markSent(report, batch), batch, [{ bucket: 'due', summary: '周五前报价', quote: '请在周五下班前提供报价', deadline: '周五下班前', replies: ['可以'], scam: null }, null])
    expect(status).toBe('ready')
    expect(mails.map(({ state }) => state)).toEqual(['done', 'missed', 'done'])
    expect(mails[0]!.conclusion).toEqual({ bucket: 'due', summary: '周五前报价', quote: '请在周五下班前提供报价', deadline: { text: '周五下班前', date: '2026-12-25' }, replies: [{ optionId: 'r1', label: '可以' }], scam: null })
  })

  it('keeps an unknown result apart from one that surely did not run', () => {
    const sent = markSent(report, batch)
    expect(applyModelFailure(sent, batch, { kind: 'unknown', reason: 'other' }).mails.map(({ state }) => state)).toEqual(['unknown', 'unknown', 'done'])
    expect(applyModelFailure(sent, batch, { kind: 'rejected', reason: 'insufficient-balance' }).mails.map(({ state }) => state)).toEqual(['waiting', 'waiting', 'done'])
    expect([
      resolveFailedStatus({ kind: 'unknown', reason: 'insufficient-balance' }), resolveFailedStatus({ kind: 'rejected', reason: 'insufficient-balance' }), resolveFailedStatus({ kind: 'not-sent', reason: 'unavailable' }),
      resolveFailedStatus({ kind: 'rejected', reason: 'other' }), resolveFailedStatus({ kind: 'not-sent', reason: 'other' }),
    ]).toEqual(['result-unknown', 'insufficient-balance', 'model-unavailable', 'model-busy', 'analysis-failed'])
  })

  it('recognises on the next start what may have been charged', () => {
    expect(recoverReport(markSent(report, batch))).toMatchObject({ status: 'result-unknown', mails: [{ state: 'unknown' }, { state: 'unknown' }, { state: 'done' }] })
    expect(recoverReport(report)).toMatchObject({ status: 'analysis-failed', mails: [{ state: 'waiting' }, { state: 'waiting' }, { state: 'done' }] })
    const ready = { ...report, status: 'ready' as const }
    expect(recoverReport(ready)).toBe(ready)
  })

  it('does the same batch again, whatever the model', () => {
    const failed = applyModelFailure(markSent(report, batch), batch, { kind: 'unknown', reason: 'other' })
    expect(listRerunMails(failed).map(({ mailId }) => mailId)).toEqual(['mail-000001', 'mail-000002'])
    const again = prepareRerun(failed, 'claude')
    expect(again).toMatchObject({ status: 'running', aiFamily: 'claude' })
    expect(selectBatch(again, mailRules()).mails.map(({ mailId }) => mailId)).toEqual(['mail-000001', 'mail-000002'])
  })

  it('lets yesterday use what was concluded today', () => {
    const yesterday = storedReport({ status: 'result-unknown', mails: [storedMail('1', { state: 'unknown' })] })
    const today = storedReport({ status: 'ready', mails: [storedMail('1', { state: 'done', conclusion: storedConclusion() })] })
    expect(adoptConclusions(yesterday, today)).toMatchObject({ status: 'ready', mails: [{ state: 'done', conclusion: storedConclusion() }] })
    expect(adoptConclusions(yesterday, storedReport({ mails: [storedMail('2', { state: 'done' })] }))).toBe(yesterday)
  })
})

describe('disconnecting a mailbox', () => {
  it('removes only its own mail', () => {
    const report = storedReport({ status: 'result-unknown', mails: [storedMail('1', { state: 'unknown' }), storedMail('2', { mailboxId: mailboxB, state: 'done' })], skipped: { [mailboxA]: 1, [mailboxB]: 2 }, failedMailboxIds: [mailboxA] })
    expect(removeMailbox(report, mailboxA)).toMatchObject({ status: 'ready', mails: [{ mailboxId: mailboxB }], skipped: { [mailboxB]: 2 }, failedMailboxIds: [] })
    expect(removeMailbox(report, mailboxB)).toMatchObject({ status: 'result-unknown' })
  })

  it('says when nothing is left', () => {
    expect(removeMailbox(storedReport({ status: 'ready', mails: [storedMail('1')] }), mailboxA)).toBeNull()
  })
})
