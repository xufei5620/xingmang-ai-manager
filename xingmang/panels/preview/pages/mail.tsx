import { useState } from 'react'
import type { MailAppState, MailBody, MailRef, MailReport } from '../../../core/mail-contract'
import { mailBodies, mailNow, mailState, miaTranslation, partlyFailedReport, quietReport, sampleDraft, todayReport } from '../../fixtures/mail'
import { MailApp } from '../../pages/mail/MailApp'
import { describeDisclosure } from '../../pages/mail/mail-view'
import { createReplyWorkStore } from '../../pages/mail/reply-work'
import type { MailActions, MailView } from '../../pages/mail/types'
import { definePreviewPage, type PreviewContext } from '../preview-page'

interface MailSample {
  state: MailAppState
  view: MailView
  report?: MailReport
}

function report(mailId: string | null = null): MailView {
  return { screen: 'report', reportId: null, mailId }
}
const nothingConnected: MailAppState = { ...mailState, enabled: false, mailboxes: [], reports: [], nextRunAt: null }
const failedState: MailAppState = { ...mailState, mailboxes: mailState.mailboxes.map((box) => box.providerId === 'qq' ? { ...box, health: 'credential-invalid' } : box) }

function wait<T>(value: T): Promise<{ data: T }> {
  return new Promise((resolve) => window.setTimeout(() => resolve({ data: value }), 900))
}

function MailPreview({ sample, context }: { sample: MailSample; context: PreviewContext }) {
  const [state, setState] = useState(sample.state)
  const [replyWork] = useState(createReplyWorkStore)
  const [view, setView] = useState(sample.view)
  const [reports, setReports] = useState<Readonly<Record<string, MailReport>>>({ 'day-24': sample.report ?? todayReport, 'day-23': quietReport })
  const [bodies, setBodies] = useState<Readonly<Record<string, MailBody>>>(mailBodies)
  const reportId = view.screen === 'report' && view.reportId ? view.reportId : 'day-24'
  const shown = reports[reportId] ?? { ...quietReport, reportId }
  const settings = (change: Partial<MailAppState['settings']>) => setState((current) => ({ ...current, settings: { ...current.settings, ...change } }))
  const change = (mail: MailRef, edit: Partial<MailReport['items'][number]>) => setReports((all) => {
    const target = all[mail.reportId] ?? { ...quietReport, reportId: mail.reportId }
    return { ...all, [mail.reportId]: { ...target, items: target.items.map((item) => item.mailId === mail.mailId ? { ...item, ...edit } : item) } }
  })
  function run() {
    setState((current) => ({ ...current, enabled: true, reports: mailState.reports, runningReportId: 'day-24' }))
    setView(report())
    const step = (phase: MailReport['phase']) => setReports((all) => ({ ...all, 'day-24': { ...todayReport, status: 'running', phase } }))
    step('receiving')
    window.setTimeout(() => step('filtering'), 1500)
    window.setTimeout(() => step('analyzing'), 2500)
    window.setTimeout(() => {
      setReports((all) => ({ ...all, 'day-24': todayReport }))
      setState((current) => ({ ...current, runningReportId: null }))
    }, 4500)
  }
  const actions: MailActions = {
    connect: async ({ providerId, address, mailboxId }) => {
      await wait(null)
      const box = { mailboxId: mailboxId ?? `box-${providerId}`, providerId, maskedAddress: address.replace(/^(.).*(@.*)$/, '$1***$2'), health: 'ok' as const }
      setState((current) => ({ ...current, mailboxes: [...current.mailboxes.filter((other) => other.mailboxId !== box.mailboxId), box] }))
      return { data: null }
    },
    disconnect: async (mailboxId) => {
      setState((current) => ({ ...current, mailboxes: current.mailboxes.filter((box) => box.mailboxId !== mailboxId), enabled: current.mailboxes.length > 1 }))
      return { data: null }
    },
    openWebmail: () => {},
    copy: async () => true,
    setDailyTime: async (dailyTime) => settings({ dailyTime }),
    setAiFamily: (aiFamily) => settings({ aiFamily }),
    setFiltered: (category, filtered) => settings({ filtered: { ...state.settings.filtered, [category]: filtered } }),
    setSenderBlocked: (senderId, blocked) => setState((current) => ({ ...current, frequentSenders: current.frequentSenders.map((sender) => sender.senderId === senderId ? { ...sender, blocked } : sender) })),
    setKeywords: async (blockedKeywords) => settings({ blockedKeywords }),
    acceptAndStart: async () => {
      run()
      return { data: null }
    },
    runNow: run,
    rerun: run,
    recharge: () => context.goTo('recharge'),
    reloadReport: () => {},
    reloadMail: () => {},
    async setDone(mail, done) {
      change(mail, { done })
      return { sameView: true }
    },
    setBucket: (mail, bucket) => change(mail, { bucket: bucket ?? 'other' }),
    async setImportant(mail, importantSender) {
      change(mail, { importantSender, bucket: importantSender ? 'reply' : 'other' })
      return { sameView: true }
    },
    setReminder: async (mail, on) => {
      change(mail, { reminder: on ? 'on' : 'off' })
      return { data: null }
    },
    draftReply: ({ mailId }, source) => wait(sampleDraft(mailId, source)),
    translate: async ({ mailId }) => {
      await wait(null)
      setBodies((all) => {
        const current = all[mailId]
        return current ? { ...all, [mailId]: { ...current, translation: miaTranslation } } : all
      })
      return { data: miaTranslation }
    },
  }
  const mailId = view.screen === 'report' ? view.mailId : null
  return (
    <MailApp
      data={{
        state, report: shown, reportFailure: null, bodyFailure: null, now: mailNow,
        body: mailId === null ? null : bodies[mailId] ?? { mailId, paragraphs: ['您好，这是一封示例邮件。'], quote: null, suspiciousNote: null, suspiciousQuote: null, hiddenLinkCount: 0, translation: null },
        disclosure: describeDisclosure,
      }}
      view={view}
      actions={actions}
      replyWork={replyWork}
      back={context.back}
      onView={setView}
      notify={context.notify}
    />
  )
}

export default definePreviewPage<MailSample>({
  id: 'mail',
  place: 'main',
  data: { state: mailState, view: report() },
  scenarios: {
    应用4_邮件汇报_1未连接: { data: { state: nothingConnected, view: report() } },
    应用4_邮件汇报_2获取授权码: { data: { state: nothingConnected, view: { screen: 'setup', step: 'credential', providerId: 'qq', from: 'setup' } } },
    应用4_邮件汇报_3隐私过滤: { data: { state: { ...nothingConnected, mailboxes: mailState.mailboxes.slice(0, 1) }, view: report() } },
    应用4_邮件汇报_4今日汇报: {},
    应用4_邮件汇报_5查看原文与回复: { data: { state: mailState, view: report('chen') } },
    应用4_邮件汇报_6无重要邮件: { data: { state: mailState, view: { screen: 'report', reportId: 'day-23', mailId: null } } },
    应用4_邮件汇报_7连接失败: { data: { state: failedState, view: report(), report: partlyFailedReport } },
    应用4_邮件汇报_8设置: { data: { state: mailState, view: { screen: 'settings' } } },
    应用4_邮件汇报_设置_深色: { theme: 'dark', data: { state: mailState, view: { screen: 'settings' } } },
  },
  draw: (sample, context) => <MailPreview sample={sample} context={context} />,
})
