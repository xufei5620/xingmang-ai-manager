import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { MailAppState, MailReport } from '../../../core/mail-contract'
import { mailBodies, mailNow, mailState, miaTranslation, partlyFailedReport, stoppedReport, todayReport } from '../../fixtures/mail'
import { MailApp, settleMailView } from './MailApp'
import type { MailActions, MailData, MailView } from './types'

const nothing = () => {}
const done = async () => ({ data: null })
const actions: MailActions = {
  connect: done, disconnect: done, readClipboard: async () => '', openWebmail: nothing, copy: async () => true, setDailyTime: nothing, setAiFamily: nothing, setFiltered: nothing,
  setSenderBlocked: nothing, setKeywords: nothing, acceptAndStart: done, runNow: nothing, rerun: nothing, recharge: nothing, setDone: nothing, setBucket: nothing, setImportant: nothing,
  setReminder: done, draftReply: async () => ({ error: '' }), translate: async () => ({ error: '' }),
}
const reportView: MailView = { screen: 'report', reportId: null, mailId: null }

function draw(view: MailView = reportView, change: Partial<MailData> = {}): string {
  return renderToStaticMarkup(<MailApp data={{ state: mailState, report: todayReport, body: null, now: mailNow, disclosure: (model) => `发送给 ${model}`, ...change }} view={view} actions={actions} back={{ label: '应用中心', onBack: nothing }} onView={nothing} notify={nothing} />)
}

function drawStopped(change: Partial<MailReport>): string {
  return draw(reportView, { report: { ...stoppedReport, ...change } })
}

describe('settleMailView', () => {
  const empty: MailAppState = { ...mailState, enabled: false, mailboxes: [] }

  it('stays in setup until the customer agreed, wherever the page was opened from', () => {
    expect(settleMailView(reportView, empty)).toMatchObject({ screen: 'setup', step: 'choose' })
    expect(settleMailView({ screen: 'settings' }, { ...mailState, enabled: false })).toMatchObject({ screen: 'setup', step: 'privacy' })
    expect(settleMailView({ screen: 'setup', step: 'privacy', providerId: 'qq', from: 'setup' }, empty)).toMatchObject({ step: 'choose' })
  })

  it('leaves the first setup once reports are on, but lets another mailbox be added', () => {
    expect(settleMailView({ screen: 'setup', step: 'privacy', providerId: 'qq', from: 'setup' }, mailState)).toEqual(reportView)
    expect(settleMailView({ screen: 'setup', step: 'credential', providerId: 'icloud', from: 'settings' }, mailState)).toMatchObject({ screen: 'setup' })
  })
})

describe('MailApp', () => {
  it('shows neither the source nor the reply area for a mail nobody opened', () => {
    const html = draw()
    expect(html).toContain('23 封新邮件，3 封待回复')
    expect(html).toContain('5 封未分析')
    expect(html).not.toContain('回复草稿')
  })

  it('shows mail text as text, never as markup', () => {
    const body = { ...mailBodies.chen!, paragraphs: ['<img src=x onerror=alert(1)>'], quote: null }
    const html = draw({ ...reportView, mailId: 'chen' }, { body })
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('<img src=x')
  })

  it('never shows the body of another mail while the opened one is loading', () => {
    const html = draw({ ...reportView, mailId: 'chen' }, { body: mailBodies.lin! })
    expect(html).toContain('正在读取')
    expect(html).not.toContain('家长会')
  })

  it('warns about a suspicious mail and offers no reply to it', () => {
    const html = draw({ ...reportView, mailId: 'fake' }, { body: mailBodies.fake! })
    expect(html).toContain('疑似诈骗邮件')
    expect(html).toContain('链接已屏蔽')
    expect(html).not.toContain('回复草稿')
    expect(html).not.toContain('标为重要')
  })

  it('offers a translation only for foreign mail, and a language switch once there is one', () => {
    expect(draw({ ...reportView, mailId: 'mia' }, { body: mailBodies.mia! })).toContain('翻译为中文')
    expect(draw({ ...reportView, mailId: 'chen' }, { body: mailBodies.chen! })).not.toContain('翻译为中文')
    expect(draw({ ...reportView, mailId: 'mia' }, { body: { ...mailBodies.mia!, translation: miaTranslation } })).toContain('aria-label="语言"')
  })

  it('names the mailbox that failed and still shows the mail of the others', () => {
    const state = { ...mailState, mailboxes: mailState.mailboxes.map((box) => box.providerId === 'qq' ? { ...box, health: 'credential-invalid' as const } : box) }
    const html = draw(reportView, { state, report: partlyFailedReport })
    expect(html).toContain('QQ 邮箱连接失败')
    expect(html).toContain('重新连接')
    expect(html).toContain('杂志申请刊登茶碗照片')
  })

  it('never offers another model when the balance ran out or the charge is unknown', () => {
    const balance = drawStopped({ status: 'insufficient-balance', rerun: { kind: 'same-model', mayHaveCharged: false } })
    expect(balance).toContain('去充值')
    expect(balance).not.toContain('更换模型')
    const unknown = drawStopped({ status: 'result-unknown', rerun: { kind: 'same-model', mayHaveCharged: true } })
    expect(unknown).toContain('上次分析可能已扣费，重新分析会再次扣费。')
    expect(unknown).not.toContain('更换模型')
    expect(drawStopped({ status: 'model-busy' })).toContain('更换模型')
  })

  it('shows no mail of a report that was not analysed', () => {
    expect(drawStopped({ items: todayReport.items })).not.toContain('订购 40 只茶杯')
  })

  it('says so when nothing can be stored safely', () => {
    expect(draw({ screen: 'settings' }, { state: { ...mailState, sessionOnly: true } })).toContain('仅保留到退出软件')
  })

  it('cannot be agreed to without a model', () => {
    const state: MailAppState = { ...mailState, enabled: false, aiOptions: [] }
    const html = draw(reportView, { state })
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>同意并开始/)
    expect(html).toContain('请选择分析模型')
  })
})
