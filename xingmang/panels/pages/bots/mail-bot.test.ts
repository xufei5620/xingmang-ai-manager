import { describe, expect, it } from 'vitest'
import type { MailAppState, MailReportSummary } from '../../../core/mail-contract'
import { mailNow, mailState } from '../../fixtures/mail'
import { resolveMailEntry } from './mail-bot'

const today: MailReportSummary = { reportId: 'day-24', date: '2026-12-24', status: 'ready', pendingReplyCount: 3, startedAt: new Date(2026, 11, 24, 8, 0).toISOString(), analyzedCount: 23 }

function resolve(change: Partial<MailAppState> = {}) {
  return resolveMailEntry({ kind: 'known', state: { ...mailState, reports: [today], ...change } }, mailNow)
}

describe('the mail helper on the bots page', () => {
  it('asks to connect a mailbox only when none is connected', () => {
    expect(resolve({ mailboxes: [] })).toEqual({ mail: null, offersMail: true })
    expect(resolve().offersMail).toBe(false)
  })

  it('shows how many mails wait for a reply, like the mockup', () => {
    expect(resolve().mail).toEqual({ name: '邮件助手', tone: 'waiting', statusLabel: '3 封待回复', attentionText: '3 封待回复', lastRun: { startedAt: today.startedAt, summary: '分析 23 封邮件' } })
  })

  it('neither asks to connect nor invents a count before mail was read', () => {
    expect(resolveMailEntry({ kind: 'unknown' }, mailNow)).toEqual({ mail: null, offersMail: false })
    const failed = resolveMailEntry({ kind: 'failed' }, mailNow)
    expect(failed).toMatchObject({ mail: { tone: 'failed', attentionText: '未能读取邮件汇报' }, offersMail: false })
  })

  it('never asks to connect while mail is switched off, and still shows what waits', () => {
    expect(resolve({ switchedOff: true, mailboxes: [] })).toEqual({ mail: null, offersMail: false })
    expect(resolve({ switchedOff: true }).mail).toMatchObject({ statusLabel: '3 封待回复' })
    expect(resolve({ switchedOff: true, reports: [] })).toMatchObject({ mail: { tone: 'quiet', statusLabel: '已暂时停用', attentionText: null }, offersMail: false })
    expect(resolve({ switchedOff: true, enabled: false, reports: [] }).mail?.attentionText).toBeNull()
  })

  it('says what is wrong instead of a count that may be incomplete', () => {
    const none = { ...today, pendingReplyCount: 0 }
    const broken = mailState.mailboxes.map((mailbox) => ({ ...mailbox, health: 'credential-invalid' as const }))
    expect(resolve({ reports: [{ ...none, status: 'mailbox-failed' }] }).mail).toMatchObject({ tone: 'failed', attentionText: '汇报未完成', lastRun: { summary: '汇报未完成' } })
    expect(resolve({ mailboxes: broken, reports: [none] }).mail).toMatchObject({ tone: 'failed', attentionText: '邮箱连接失败' })
    expect(resolve({ mailboxes: broken }).mail).toMatchObject({ tone: 'waiting', attentionText: '3 封待回复，邮箱连接失败' })
  })

  it('covers a mailbox that has not started, a running report and a quiet day', () => {
    expect(resolve({ enabled: false, reports: [] }).mail).toMatchObject({ tone: 'waiting', attentionText: '邮箱已连接，尚未开始汇报' })
    expect(resolve({ runningReportId: 'day-24', reports: [{ ...today, status: 'running', pendingReplyCount: 0 }] }).mail).toMatchObject({ tone: 'running', attentionText: null, lastRun: null })
    expect(resolve({ reports: [{ ...today, pendingReplyCount: 0 }] }).mail).toMatchObject({ tone: 'quiet', statusLabel: '暂无待回复', attentionText: null })
    expect(resolve({ reports: [] }).mail).toMatchObject({ statusLabel: '等待下次汇报', lastRun: null })
  })
})
