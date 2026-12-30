import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { MailAppState, MailReport } from '../../../core/mail-contract'
import { mailBodies, mailNow, mailState, miaTranslation, partlyFailedReport, sampleDraft, stoppedReport, todayReport } from '../../fixtures/mail'
import { MailApp, settleMailView } from './MailApp'
import { createReplyWorkStore, editDraft, readDraft, readyDraft, toDraftPieces, type ReplyWorkStore } from './reply-work'
import type { MailActions, MailData, MailView } from './types'

const nothing = () => {}
const done = async () => ({ data: null })
const actions: MailActions = {
  connect: done, disconnect: done, openWebmail: nothing, copy: async () => true, setDailyTime: done, setAiFamily: nothing, setFiltered: nothing,
  setSenderBlocked: nothing, setKeywords: done, acceptAndStart: done, runNow: nothing, rerun: nothing, recharge: nothing, reloadReport: nothing, reloadMail: nothing, setDone: async () => null, setBucket: nothing, setImportant: async () => null,
  setReminder: done, draftReply: async () => ({ error: '' }), translate: async () => ({ error: '' }),
}
const reportView: MailView = { screen: 'report', reportId: null, mailId: null }

function draw(view: MailView = reportView, change: Partial<MailData> = {}, replyWork: ReplyWorkStore = createReplyWorkStore()): string {
  return renderToStaticMarkup(<MailApp data={{ state: mailState, report: todayReport, reportFailure: null, body: null, bodyFailure: null, now: mailNow, disclosure: (model) => `发送给 ${model}`, ...change }} view={view} actions={actions} replyWork={replyWork} back={{ label: '应用中心', onBack: nothing }} onView={nothing} notify={nothing} onRetryCleanup={nothing} />)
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

  it('uses the first connected mailbox instead of a remembered choice or unfinished form', () => {
    const first = mailState.mailboxes[0]!
    const state = { ...empty, mailboxes: [first] }
    for (const step of ['choose', 'credential'] as const) {
      const view = { screen: 'setup', step, providerId: 'icloud', from: 'setup' } as const
      expect(settleMailView(view, empty)).toEqual(view)
      expect(settleMailView(view, state)).toEqual({ screen: 'setup', step: 'privacy', providerId: first.providerId, from: 'setup' })
      expect(draw(view, { state })).toContain('同意并开始')
    }
  })

  it('offers a way to replace the connected mailbox before consent, even without a model', () => {
    const first = mailState.mailboxes[0]!
    const html = draw(reportView, { state: { ...empty, mailboxes: [first], aiOptions: [] } })
    expect(html).toContain(first.maskedAddress)
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>断开并更换邮箱<\/button>/)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>同意并开始/)
    expect(draw(reportView, { state: empty })).not.toContain('断开并更换邮箱')
  })

  it('leaves the first setup once reports are on, but lets another mailbox be added', () => {
    expect(settleMailView({ screen: 'setup', step: 'privacy', providerId: 'qq', from: 'setup' }, mailState)).toEqual(reportView)
    expect(settleMailView({ screen: 'setup', step: 'credential', providerId: 'icloud', from: 'settings' }, mailState)).toMatchObject({ screen: 'setup' })
  })
})

describe('MailApp', () => {
  const initial = { state: { ...mailState, enabled: false, mailboxes: [], reports: [] }, report: null }

  it('names every supported personal mail suffix and sets expectations for Outlook before setup', () => {
    const html = draw(reportView, initial)
    for (const suffix of ['qq.com', 'vip.qq.com', 'foxmail.com', '163.com', '126.com', 'yeah.net', 'icloud.com', 'me.com', 'mac.com', 'gmail.com', 'googlemail.com']) {
      expect(html, suffix).toContain(`@${suffix}`)
    }
    expect(html).toContain('暂不支持 Outlook')
    expect(draw({ screen: 'settings' })).toContain('暂不支持 Outlook')
  })

  it.each(['qq', 'netease', 'icloud', 'gmail'] as const)('shows keyboard paste instructions with no clipboard button for %s', (providerId) => {
    const html = draw({ screen: 'setup', step: 'credential', from: 'setup', providerId }, initial)
    expect(html).toContain('按 Ctrl+V（⌘V）粘贴')
    expect(html).not.toContain('>粘贴</button>')
    expect(html).toContain('type="password"')
  })

  it('offers all NetEase sites before typing and the correct one when renewing', () => {
    const view = { screen: 'setup', step: 'credential', from: 'setup', providerId: 'netease' } as const
    const first = draw(view, initial)
    for (const host of ['mail.163.com', 'mail.126.com', 'mail.yeah.net']) expect(first).toContain(host)
    const mailbox = { mailboxId: 'box-126', providerId: 'netease', health: 'credential-invalid', maskedAddress: 'l***n@126.com' } as const
    const renew = draw({ ...view, from: 'settings', mailboxId: mailbox.mailboxId }, { state: { ...mailState, mailboxes: [mailbox] } })
    expect(renew).toContain(mailbox.maskedAddress)
    expect(renew).not.toContain('mail-steps')
    expect(renew).toContain('mail.126.com')
    expect(renew).not.toContain('mail.163.com')
    expect(renew).not.toContain('mail.yeah.net')
  })

  it('keeps the masked address and the right password name visible when the mailbox has to be connected again', () => {
    for (const [providerId, domain, label] of [['gmail', 'gmail.com', '应用专用密码'], ['icloud', 'icloud.com', 'App 专用密码']] as const) {
      const mailbox = { mailboxId: 'renew', providerId, maskedAddress: `l***n@${domain}`, health: 'credential-invalid' as const }
      const state = { ...mailState, mailboxes: [mailbox] }
      const settings = draw({ screen: 'settings' }, { state })
      expect(settings).toContain(mailbox.maskedAddress)
      expect(settings).toContain(`${label}已失效`)
      const report = { ...todayReport, status: 'mailbox-failed' as const, failedMailboxIds: [mailbox.mailboxId] }
      expect(draw(reportView, { state, report })).toContain(`${label}已失效`)
    }
  })

  it('labels only the sample inbox shown before the first connection', () => {
    const state = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const sample = draw(reportView, { state, report: null })
    expect(sample).toMatch(/mail-sample[^]*?>示例<[^]*?23 封新邮件，3 封待回复/)
    expect(draw()).not.toContain('>示例<')
  })

  it('restores just the address when reopening the connection form', () => {
    const state = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const view = { screen: 'setup', step: 'credential', providerId: 'qq', from: 'setup' } as const
    const html = draw(view, { state, report: null, initialAddress: 'draft@qq.com' })
    expect(html).toMatch(/type="email"[^>]+value="draft@qq.com"/)
    expect(html).toMatch(/type="password"[^>]+value=""/)
  })

  it('offers cleanup retry in reports, settings and setup after the last mailbox leaves', () => {
    const cleanupNotice = '邮箱已断开，部分本机记录未能清理'
    const state = { ...mailState, cleanupNotice }
    const empty = { ...state, mailboxes: [], reports: [], enabled: false }
    for (const html of [draw(reportView, { state }), draw({ screen: 'settings' }, { state }), draw(reportView, { state: empty, report: null })]) {
      expect(html).toContain(cleanupNotice)
      expect(html).toMatch(/<button[^>]*>重试清理<\/button>/)
    }
    expect(draw()).not.toContain('重试清理')
  })

  it('hides the previous cleanup action until the first connection is confirmed', () => {
    const state = { ...mailState, enabled: false, mailboxes: [], reports: [], cleanupNotice: '清理未完成' }
    const view = { screen: 'setup', step: 'credential', providerId: 'qq', from: 'setup' } as const
    const checking = draw(view, { state, report: null, connectionCheck: { failure: '未能读取', reload: nothing } })
    expect(checking).toContain('重新读取')
    expect(checking).not.toContain('重试清理')
    expect(checking).not.toContain(state.cleanupNotice)
    expect(draw(view, { state, report: null })).toContain('重试清理')
  })

  it('warns before manual analysis when the automatic run has been paused for today', () => {
    const historyNotice = '今天已暂停自动整理。手动整理可能重复扣费。'
    const state = { ...mailState, historyNotice }
    const empty = draw(reportView, { state: { ...state, reports: [] }, report: null })
    expect(empty).toContain(historyNotice)
    expect(empty).not.toContain('首份汇报将于')
    expect(empty).toContain('立即更新')
    expect(draw(reportView, { state })).toContain(historyNotice)
    expect(draw({ screen: 'settings' }, { state })).toContain(historyNotice)
    expect(draw(reportView, { state: { ...state, enabled: false } })).toContain(historyNotice)
    expect(draw()).not.toContain(historyNotice)
  })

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

  it('shows a translation that finished while the reader was away without another click', () => {
    const html = draw({ ...reportView, mailId: 'mia' }, { body: { ...mailBodies.mia!, translation: miaTranslation } })
    expect(html).toContain(miaTranslation.subject)
    expect(html).toContain('由 AI 翻译，请以原文为准')
    expect(html).not.toContain('翻译为中文')
  })

  it.each(['126.com', 'yeah.net'])('shows the connected %s mailbox in the reader without labeling it as 163', (domain) => {
    const mailbox = { mailboxId: 'box-netease', providerId: 'netease', maskedAddress: `a***x@${domain}`, health: 'ok' } as const
    const report = { ...todayReport, items: todayReport.items.map((entry) => entry.mailId === 'mia' ? { ...entry, mailboxId: mailbox.mailboxId, providerId: mailbox.providerId } : entry) }
    const html = draw({ ...reportView, mailId: 'mia' }, { state: { ...mailState, mailboxes: [mailbox] }, report, body: mailBodies.mia! })
    expect(html).toContain(domain === '126.com' ? '，126 邮箱' : '，yeah.net 邮箱')
    expect(html).not.toContain('，163 邮箱')
  })

  it('names the mailbox that failed and still shows the mail of the others', () => {
    const state = { ...mailState, mailboxes: mailState.mailboxes.map((box) => box.providerId === 'qq' ? { ...box, health: 'credential-invalid' as const } : box) }
    const html = draw(reportView, { state, report: partlyFailedReport })
    expect(html).toContain('QQ 邮箱连接失败')
    expect(html).toContain('重新连接')
    expect(html).toContain('杂志申请刊登茶碗照片')
  })

  it('keeps the mail report off the top-up path when the model or subscription cannot be used', () => {
    const html = drawStopped({ status: 'model-unavailable', rerun: { kind: 'any-model', mayHaveCharged: false } })
    expect(html).toContain('暂时无法使用')
    expect(html).not.toMatch(/余额不足|去充值|订阅额度/)
    const subscription = drawStopped({ status: 'subscription-limit', rerun: { kind: 'any-model', mayHaveCharged: false } })
    expect(subscription).toContain('订阅额度暂不可用')
    expect(subscription).toContain('检查订阅')
    expect(subscription).toContain('调整扣费顺序')
    expect(subscription).not.toMatch(/余额不足|去充值/)
    const previous = drawStopped({ status: 'subscription-limit', rerun: { kind: 'any-model', mayHaveCharged: true } })
    expect(previous).toContain('订阅额度暂不可用')
    expect(previous).toContain('上次分析可能已扣费')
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

  it('warns about a second charge whatever stopped the last analysis', () => {
    const failed = drawStopped({ status: 'analysis-failed', rerun: { kind: 'any-model', mayHaveCharged: true } })
    expect(failed).toContain('上次分析可能已扣费，重新分析会再次扣费。')
    expect(failed).toContain('更换模型')
    const busy = drawStopped({ status: 'model-busy', rerun: { kind: 'any-model', mayHaveCharged: false } })
    expect(busy).toContain('重试')
    expect(busy).not.toContain('扣费')
  })

  it('shows analyzed mail alongside the manual retry and charge warning for an uncertain batch', () => {
    const html = draw(reportView, { report: { ...todayReport, status: 'result-unknown', rerun: { kind: 'any-model', mayHaveCharged: true } } })
    expect(html).toContain('杂志申请刊登茶碗照片')
    expect(html).toContain('上次分析可能已扣费，重新分析会再次扣费。')
    expect(html).toMatch(/<button[^>]*>重新分析<\/button>/)
  })

  it('lets a mail be marked as answered without writing a draft first', () => {
    const html = draw({ ...reportView, mailId: 'mia' }, { body: mailBodies.mia! })
    expect(html).toContain('标为已回复')
    expect(html).toContain('提前一天提醒')
    expect(html).not.toContain('复制并打开邮箱')
  })

  it('says that the settings were lost, and lets the customer fill in the words again before agreeing', () => {
    const lost: MailAppState = { ...mailState, enabled: false, mailboxes: [], settingsLost: true }
    expect(draw(reportView, { state: lost })).toContain('邮箱设置无法读取，每日汇报已停止。以前的汇报仍在本机，重新开始后可查看。')
    expect(draw(reportView, { state: { ...lost, reports: [] } })).not.toContain('以前的汇报')
    expect(draw(reportView, { state: { ...lost, settingsLost: false } })).not.toContain('无法读取')
    const privacy = draw(reportView, { state: { ...lost, mailboxes: mailState.mailboxes } })
    expect(privacy).toContain('请重新设置过滤')
    expect(privacy).toContain('添加关键词')
  })

  it('says what connecting costs right above the button, and that connecting again after a disconnect costs again', () => {
    const connecting: MailView = { screen: 'setup', step: 'credential', providerId: 'qq', from: 'settings' }
    function readCharge(view: MailView, change: Partial<MailAppState> = {}): string | undefined {
      return /aria-describedby="mail-connect-note".*<p id="mail-connect-charge"[^>]*>([^<]+)<\/p><button type="submit"[^>]* aria-describedby="mail-connect-charge">连接<\/button>/.exec(draw(view, { state: { ...mailState, ...change } }))?.[1]
    }
    const first = '连接后将整理最近 24 小时的邮件，按实际用量扣费。断开后重新连接，会重新整理并再次扣费。'
    expect(readCharge(connecting)).toBe(first)
    expect(readCharge({ ...connecting, from: 'setup' }, { enabled: false, mailboxes: [], reports: [] })).toBe(first)
    // 不能加密的电脑上，不用点断开，退出以后本机的记录也没了。
    expect(readCharge(connecting, { sessionOnly: true })).toBe('连接后将整理最近 24 小时的邮件，按实际用量扣费。断开、退出登录或退出软件后重新连接，会重新整理并再次扣费。')
    // 只是换授权码：以前整理过的还认得出来。
    expect(readCharge({ ...connecting, mailboxId: 'box-qq' })).toBe('重新连接后，只整理尚未整理的邮件，按实际用量扣费。')
  })

  it('promises encrypted saving only where the computer can encrypt', () => {
    const connecting: MailView = { screen: 'setup', step: 'credential', providerId: 'qq', from: 'settings' }
    expect(draw(connecting, { state: mailState })).toContain('加密保存在本机，断开连接时删除')
    const plain = draw(connecting, { state: { ...mailState, sessionOnly: true } })
    expect(plain).toContain('当前系统无法加密保存，授权码仅保留到退出软件')
    expect(plain).not.toContain('加密保存在本机')
  })

  it('brings back the filled blanks and the unsent sentence of a mail opened again', () => {
    const replyWork = createReplyWorkStore()
    const pieces = toDraftPieces({ mailId: 'chen', source: { optionId: 'accept' }, chineseMeaning: null, parts: [{ kind: 'text', text: '单价 ' }, { kind: 'blank', blankId: 'price', blank: 'price', label: '价格' }] })
    replyWork.change('chen', () => ({ chosen: 'option:accept', instruction: '语气客气一点', drafts: { 'option:accept': { status: 'ready', chineseMeaning: null, pieces: pieces.map((piece) => piece.kind === 'blank' ? { ...piece, value: '58' } : piece) } } }))
    const html = draw({ ...reportView, mailId: 'chen' }, { body: mailBodies.chen! }, replyWork)
    expect(html).toContain('value="58"')
    expect(html).toContain('value="语气客气一点"')
    expect(draw({ ...reportView, mailId: 'lin' }, { body: mailBodies.lin! }, replyWork)).not.toContain('value="58"')
  })

  it('keeps new replies locked for this mail only when viewing an earlier draft', () => {
    const store = createReplyWorkStore()
    store.change('chen', (work) => ({
      ...work, chosen: 'option:accept', requested: 'custom:另约时间', drafts: {
        'option:accept': { status: 'ready', pieces: [{ kind: 'text', text: '客户改过的报价' }], chineseMeaning: null },
        'custom:另约时间': { status: 'writing' },
      },
    }))
    const html = draw({ ...reportView, mailId: 'chen' }, { body: mailBodies.chen! }, store)
    expect(html).toContain('客户改过的报价')
    expect(html).toContain('生成中')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>婉拒</)
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>接受并报价</)
    expect(html).toMatch(/<input(?=[^>]*自定义回复要求)[^>]*disabled=""/)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>生成草稿</)
    expect(draw({ ...reportView, mailId: 'lin' }, { body: mailBodies.lin! }, store)).not.toMatch(/<button[^>]*disabled=""[^>]*>生成草稿</)
  })

  it('offers earlier custom drafts while the edited request is pending and names the failed request', () => {
    const store = createReplyWorkStore()
    const view = { ...reportView, mailId: 'chen' }
    store.change('chen', () => ({
      instruction: '周五联系', chosen: 'custom:周五联系', requested: 'custom:周五联系',
      drafts: {
        'custom:周四联系': { status: 'ready', pieces: [{ kind: 'text', text: '手改过的回复' }], chineseMeaning: null },
        'custom:周五联系': { status: 'writing' },
      },
    }))
    const waiting = draw(view, { body: mailBodies.chen! }, store)
    expect(waiting).toContain('周四联系')
    expect(waiting).toContain('value="周五联系"')
    expect(waiting).toMatch(/<button[^>]*disabled=""[^>]*>生成草稿</)
    store.change('chen', (work) => ({
      ...work, chosen: 'custom:周四联系', instruction: '另一份要求',
      drafts: { ...work.drafts, 'custom:周五联系': { status: 'failed', error: '未收到结果，可能已扣费。再次点击将重新发送并扣费。' } },
    }))
    const failed = draw(view, { body: mailBodies.chen! }, store)
    expect(failed).toContain('手改过的回复')
    expect(failed).toMatch(/role="alert"[^]*?周五联系[^]*?可能已扣费/)
  })

  it('recognizes a saved reply even if its earlier response was lost, without accepting one from another mail', () => {
    const store = createReplyWorkStore()
    store.change('chen', () => ({
      instruction: '下个月交付', chosen: 'custom:下个月交付', requested: 'custom:下个月交付',
      drafts: { 'option:accept': { status: 'failed', error: '未收到结果' }, 'custom:下个月交付': { status: 'writing' } },
    }))
    const replyDrafts = [sampleDraft('chen', { optionId: 'accept' }), sampleDraft('lin', { optionId: 'decline' })]
    const html = draw({ ...reportView, mailId: 'chen' }, { body: { ...mailBodies.chen!, replyDrafts } }, store)
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>接受并报价</)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>婉拒</)
    expect(html).toContain('生成中')
  })

  it('says a report or a mail could not be read instead of loading forever, and offers no paid run meanwhile', () => {
    const loading = draw(reportView, { report: null })
    expect(loading).toContain('正在读取汇报')
    expect(loading).not.toContain('立即更新')
    const failed = draw(reportView, { report: null, reportFailure: '未能读取汇报，请重试' })
    expect(failed).toContain('未能读取汇报，请重试')
    expect(failed).toContain('重新读取')
    expect(failed).not.toContain('立即更新')
    const mail = draw({ ...reportView, mailId: 'chen' }, { bodyFailure: '未能读取这封邮件，请重试' })
    expect(mail).toContain('未能读取这封邮件，请重试')
    expect(mail).not.toContain('正在读取')
  })

  it('shows no mail of a report that was not analysed', () => {
    const html = drawStopped({ items: todayReport.items.map((mail) => ({ ...mail, summary: null, bucket: 'other' })) })
    expect(html).toContain('已收取 23 封，尚未分析')
    expect(html).toContain('分析完成后可查看原文')
    expect(html).not.toContain('订购 40 只茶杯')
  })

  it('keeps showing what was analysed earlier the same day when a later run stops', () => {
    const items = todayReport.items.map((mail) => mail.mailId === 'lin' ? { ...mail, summary: null, bucket: 'other' as const } : { ...mail, summary: mail.summary ?? mail.subject })
    const html = drawStopped({ status: 'insufficient-balance', rerun: { kind: 'same-model', mayHaveCharged: false }, items })
    expect(html).toContain('23 封新邮件，1 封尚无分析结果')
    expect(html).toContain('去充值')
    expect(html).toContain('订购 40 只茶杯')
    expect(html).toContain('待回复')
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

describe('reply drafts in progress', () => {
  it('tracks text and blank edits until the original draft has been restored', () => {
    const original = readyDraft(sampleDraft('chen', { optionId: 'accept' }))
    const filled = editDraft(original, original.pieces.map((piece) => piece.kind === 'blank' ? { ...piece, value: '58' } : piece))
    expect(filled.editedFrom).toBe(original.pieces)
    const rewritten = editDraft(filled, [{ kind: 'text', text: '改写的回复' }])
    expect(rewritten.editedFrom).toBe(original.pieces)
    expect(editDraft(rewritten, original.pieces.map((piece) => ({ ...piece })))).toEqual(original)
    expect(editDraft(original, [])).toHaveProperty('editedFrom', original.pieces)
  })

  it('names the blanks that are still open and joins the rest in order', () => {
    const pieces = toDraftPieces({ mailId: 'chen', source: { optionId: 'accept' }, chineseMeaning: null, parts: [{ kind: 'text', text: '单价 ' }, { kind: 'blank', blankId: 'price', blank: 'price', label: '价格' }, { kind: 'text', text: ' 元' }] })
    expect(readDraft(pieces)).toMatchObject({ missing: ['价格'] })
    expect(readDraft(pieces.map((piece) => piece.kind === 'blank' ? { ...piece, value: ' 58 ' } : piece))).toEqual({ text: '单价 58 元', missing: [] })
  })

  it('tells every open view about a change until it stops listening', () => {
    const store = createReplyWorkStore()
    let calls = 0
    const stop = store.subscribe(() => { calls += 1 })
    store.change('chen', (work) => ({ ...work, instruction: '好的' }))
    stop()
    store.change('chen', (work) => ({ ...work, instruction: '' }))
    expect(calls).toBe(1)
    expect(store.get('lin')).toBe(store.get('mia'))
  })
})

describe('the list of frequent senders', () => {
  const note = '名单来自最近来信的发件人，仅在本机读取'

  it('says where the names come from, in settings and before the customer agreed', () => {
    expect(draw({ screen: 'settings' })).toContain(note)
    expect(draw({ screen: 'setup', step: 'privacy', providerId: 'qq', from: 'setup' }, { state: { ...mailState, enabled: false } })).toContain(note)
  })

  it('says nothing when there are no names', () => {
    expect(draw({ screen: 'settings' }, { state: { ...mailState, frequentSenders: [] } })).not.toContain(note)
  })
})
