import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { APP_CENTER_DISPLAY_NAMES } from '../../../core/app-center-contract'
import type { MailAppState, MailEvent, MailReport } from '../../../core/mail-contract'
import { mailBodies, mailState, miaTranslation, sampleDraft, todayReport } from '../../fixtures/mail'
import { describeDisclosure } from '../../pages/mail/mail-view'
import { createToastQueue, type ToastLine, type ToastMessage } from '../../ui/Toast'
import type { UiDomainApis, XingmangUiBridgeApi } from '../bridge'
import { HostApp } from '../HostApp'
import { createInitialHostState, type HostUiState } from '../host-state'
import { mailReminderRequest } from '../page-request'
import { createMailController, createMailPageMemory, type MailApi } from './mail-controller'
import { mailPage } from './MailPage'

function ok<T>(data: T) {
  return { ok: true as const, data }
}

function fail(code: string, customerMessage: string) {
  return { ok: false as const, error: { code, customerMessage, retryable: false } }
}

const reportId = mailState.reports[0]!.reportId
const report: MailReport = { ...todayReport, reportId }
const ref = { reportId, mailId: 'chen' }
const quoteReminder = { reminderId: 'chen', summary: '报价', dueDate: '2027-01-02', mail: ref }
const photoReminder = { ...quoteReminder, reminderId: 'mia', summary: '照片', mail: { reportId, mailId: 'mia' } }
const remaining = { ...mailState, mailboxes: mailState.mailboxes.filter(({ mailboxId }) => mailboxId !== 'box-qq') }
const cleaned = { ...report, items: report.items.filter(({ mailboxId }) => mailboxId !== 'box-qq') }

function delayed() {
  let finish: (value: unknown) => void = () => undefined
  const reply = new Promise((resolve) => { finish = resolve })
  return { read: () => reply, finish }
}

type Handler = (input: { reportId: string; mailId: string; mailboxId: string; expectedRevision: number; dailyTime?: string; filtered?: object }) => Promise<unknown>

function createFixture(change: { readonly [TName in keyof MailApi]?: Handler } = {}, state: MailAppState = mailState, memory = createMailPageMemory()) {
  let listener: ((event: MailEvent) => void) | null = null
  const handlers = {
    getState: async () => ok(state), getReport: async ({ reportId: id }) => ok({ ...report, reportId: id }), readMail: async ({ mailId }) => ok(mailBodies[mailId]!),
    updateSettings: async ({ expectedRevision, dailyTime, filtered }) => ok({ ...mailState.settings, revision: expectedRevision + 1, ...(dailyTime ? { dailyTime } : {}), filtered: { ...mailState.settings.filtered, ...filtered } }),
    setSenderBlocked: async () => ok(mailState.frequentSenders), runNow: async () => ok({ ...report, reportId: 'fresh', status: 'running', items: [] }), acceptAndStart: async () => ok(report), rerun: async () => ok(report),
    changeMail: async () => ok(report), connectMailbox: async () => ok(mailState.mailboxes[0]), disconnectMailbox: async ({ mailboxId }) => ok({ ...state, mailboxes: state.mailboxes.filter((box) => box.mailboxId !== mailboxId), reports: [] }),
    draftReply: async () => fail('RESULT_UNKNOWN', '未收到结果'), translateMail: async () => ok(miaTranslation), openWebmail: async () => ok(null),
    ...change,
  } satisfies Partial<Record<keyof MailApi, Handler>>
  const calls: { readonly name: string; readonly input: unknown }[] = []
  const api = Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, (input: Parameters<Handler>[0]) => {
    calls.push({ name, input })
    return (handler as Handler)(input)
  }]))
  function subscribe(next: (event: MailEvent) => void) {
    listener = next
    return () => { listener = null }
  }
  const toasts: ToastMessage[] = []
  let visible: ToastLine['shown']
  const queue = createToastQueue((message) => { visible = message })
  const openRecharge = vi.fn()
  const leave = vi.fn((open: () => void) => open())
  const service = { ...api, subscribe } as unknown as MailApi
  const controller = createMailController({
    api: service, memory, leave, writeClipboard: async () => undefined,
    notify: (message) => { toasts.push(message); queue.show(message) }, openRecharge,
  })
  const stop = controller.start()
  return {
    controller, memory, service, toasts, stop, leave,
    dismiss() {
      const message = visible
      if (message) queue.dismiss(message.key)
      return message
    },
    inputsOf: (name: keyof MailApi) => calls.filter((call) => call.name === name).map(({ input }) => input),
    get listening() { return listener !== null },
    hear(event: MailEvent) { listener?.(event) },
    async settle() { for (let round = 0; round < 40; round += 1) await Promise.resolve() },
  }
}

describe('mail controller', () => {
  it('reads the state, then the newest report, then the opened mail', async () => {
    const fixture = createFixture()
    await fixture.settle()
    expect(fixture.controller.getSnapshot()).toMatchObject({ state: { enabled: true }, report: { reportId }, body: null })
    fixture.controller.show({ screen: 'report', ...ref })
    await fixture.settle()
    expect(fixture.inputsOf('readMail')).toEqual([ref])
    expect(fixture.controller.getSnapshot().body?.mailId).toBe('chen')
    fixture.stop()
    expect(fixture.listening).toBe(false)
  })

  it('lets nothing slow cover what it heard meanwhile', async () => {
    let answer = (_value: unknown) => { /* 等下面换掉。 */ }
    const fixture = createFixture({ getState: vi.fn(() => new Promise((resolve) => { answer = resolve })) })
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...mailState, runningReportId: reportId } })
    answer(ok({ ...mailState, runningReportId: null }))
    await fixture.settle()
    expect(fixture.controller.getSnapshot().state?.runningReportId).toBe(reportId)
    fixture.hear({ type: 'report', sessionRevision: 1, report: { ...report, receivedCount: 99 } })
    await fixture.settle()
    expect(fixture.controller.getSnapshot().report?.receivedCount).toBe(99)
  })

  it('says so when reading failed and reads again when asked', async () => {
    const fixture = createFixture({ getReport: vi.fn().mockResolvedValueOnce(fail('SERVER_ERROR', '未能读取')).mockResolvedValue(ok(report)), readMail: vi.fn().mockRejectedValueOnce(new Error('C:\\Users')).mockResolvedValue(ok(mailBodies.chen)) })
    await fixture.settle()
    expect(fixture.controller.getSnapshot()).toMatchObject({ report: null, reportFailure: '未能读取' })
    fixture.controller.actions.reloadReport()
    fixture.controller.show({ screen: 'report', ...ref })
    await fixture.settle()
    expect(fixture.controller.getSnapshot()).toMatchObject({ report: { reportId }, body: null, bodyFailure: '未能读取这封邮件，请重试' })
    fixture.controller.actions.reloadMail()
    await fixture.settle()
    expect(fixture.controller.getSnapshot().body?.mailId).toBe('chen')
  })

  it('follows the newest report when the one on screen was replaced', async () => {
    const fixture = createFixture()
    await fixture.settle()
    fixture.controller.show({ screen: 'report', ...ref })
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...mailState, reports: [{ ...mailState.reports[0]!, reportId: 'fresh' }, ...mailState.reports.slice(1)] } })
    await fixture.settle()
    expect(fixture.controller.getSnapshot()).toMatchObject({ view: { reportId: null, mailId: 'chen' }, report: { reportId: 'fresh' } })
    fixture.controller.actions.setDone(ref, false)
    await fixture.settle()
    expect(fixture.inputsOf('changeMail')).toEqual([{ reportId: 'fresh', mailId: 'chen', change: { kind: 'done', done: false } }])
  })

  it('saves settings one after another, each with the newest revision', async () => {
    const fixture = createFixture()
    await fixture.settle()
    const { revision } = mailState.settings
    void fixture.controller.actions.setDailyTime('08:30')
    void fixture.controller.actions.setDailyTime('09:00')
    fixture.controller.actions.setFiltered('bank', false)
    fixture.controller.actions.setFiltered('bank', true)
    await fixture.settle()
    expect(fixture.inputsOf('updateSettings')).toEqual([
      { expectedRevision: revision, dailyTime: '08:30' }, { expectedRevision: revision + 1, dailyTime: '09:00' },
      { expectedRevision: revision + 2, filtered: { bank: false }, allowConfirmed: ['bank'] }, { expectedRevision: revision + 3, filtered: { bank: true } },
    ])
  })

  it('reads again and retries once when the settings changed elsewhere', async () => {
    const fixture = createFixture({ updateSettings: vi.fn().mockResolvedValueOnce(fail('SETTINGS_CHANGED', '设置刚刚有变化')).mockResolvedValue(ok(mailState.settings)) })
    await fixture.settle()
    await fixture.controller.actions.setDailyTime('08:30')
    expect(fixture.inputsOf('updateSettings')).toHaveLength(2)
    expect(fixture.toasts).toEqual([])
  })

  it('sends no mail when a filter switched on just before could not be saved', async () => {
    const fixture = createFixture({ updateSettings: vi.fn(async () => fail('SERVER_ERROR', '保存失败')) })
    await fixture.settle()
    fixture.controller.actions.setFiltered('bank', true)
    fixture.controller.actions.runNow()
    const accepted = fixture.controller.actions.acceptAndStart('claude')
    await fixture.settle()
    expect(fixture.inputsOf('runNow')).toEqual([])
    expect((await accepted).error).toContain('未发送')
    fixture.controller.actions.runNow()
    await fixture.settle()
    expect(fixture.inputsOf('runNow')).toHaveLength(1)
  })

  it('drafts and translates only after a model or a filter changed just before was saved', async () => {
    for (const isSaved of [true, false]) {
      let finishSaving: (reply: unknown) => void = () => undefined
      const fixture = createFixture({ updateSettings: () => new Promise((resolve) => { finishSaving = resolve }) })
      await fixture.settle()
      fixture.controller.actions.setAiFamily('claude')
      const results = [fixture.controller.actions.draftReply({ reportId, mailId: 'mia' }, { instruction: '好的' }), fixture.controller.actions.translate({ reportId, mailId: 'mia' })]
      await fixture.settle()
      expect([...fixture.inputsOf('draftReply'), ...fixture.inputsOf('translateMail')]).toEqual([])
      finishSaving(isSaved ? ok(mailState.settings) : fail('SERVER_ERROR', '保存失败'))
      const notSent = { error: '设置未保存，本次未发送，请重试' }
      expect(await Promise.all(results)).toEqual(isSaved ? [{ error: '未收到结果' }, { data: miaTranslation }] : [notSent, notSent])
      expect(fixture.inputsOf('draftReply').length + fixture.inputsOf('translateMail').length).toBe(isSaved ? 2 : 0)
    }
  })

  it('warns that a lost draft or translation may have been charged', async () => {
    const lost = () => Promise.reject(new Error('C:\\Users'))
    const fixture = createFixture({ draftReply: lost, translateMail: lost })
    await fixture.settle()
    const message = { error: '未收到结果，可能已扣费。再次点击将重新发送并扣费。' }
    expect(await fixture.controller.actions.draftReply({ reportId, mailId: 'mia' }, { instruction: '好的' })).toEqual(message)
    expect(await fixture.controller.actions.translate({ reportId, mailId: 'mia' })).toEqual(message)
  })

  it('agrees to the model named on the page, and stays there when that has changed', async () => {
    const message = '分析模型已变更，请重新查看说明'
    const fixture = createFixture({ acceptAndStart: vi.fn<Handler>().mockResolvedValueOnce(fail('CONFIRMATION_REQUIRED', message)).mockResolvedValue(ok(report)) }, { ...mailState, enabled: false })
    await fixture.settle()
    fixture.controller.show({ screen: 'settings' })
    expect(await fixture.controller.actions.acceptAndStart('claude')).toEqual({ error: message })
    expect(fixture.controller.getSnapshot().view).toEqual({ screen: 'settings' })
    expect(await fixture.controller.actions.acceptAndStart('gpt')).toEqual({ data: null })
    expect(fixture.inputsOf('acceptAndStart')).toEqual([expect.objectContaining({ aiFamily: 'claude' }), expect.objectContaining({ aiFamily: 'gpt' })])
  })

  it('never asks to try again when it is unknown whether a paid run started, and reads what is true now', async () => {
    const lost = () => Promise.reject(new Error('C:\\Users'))
    const message = '未能确认是否已开始，请先查看汇报'
    const fixture = createFixture({ acceptAndStart: lost, runNow: lost, rerun: lost })
    await fixture.settle()
    expect(await fixture.controller.actions.acceptAndStart('claude')).toEqual({ error: message })
    expect(fixture.inputsOf('getState')).toHaveLength(2)
    fixture.controller.actions.runNow()
    await fixture.settle()
    expect(fixture.inputsOf('getState')).toHaveLength(3)
    expect(fixture.inputsOf('getReport')).toHaveLength(1)
    fixture.controller.actions.rerun(reportId, 'claude')
    await fixture.settle()
    expect(fixture.inputsOf('getState')).toHaveLength(4)
    // 重新分析的那一份也要重新读，不能还是点之前的样子。
    expect(fixture.inputsOf('getReport')).toHaveLength(2)
    expect(fixture.toasts).toEqual([{ text: message }, { text: message }])
  })

  it('passes on the reason when the main process says that nothing started', async () => {
    const fixture = createFixture({ runNow: async () => fail('RUN_IN_PROGRESS', '正在整理，请稍候') })
    await fixture.settle()
    fixture.controller.actions.runNow()
    await fixture.settle()
    expect(fixture.toasts).toEqual([{ text: '正在整理，请稍候' }])
    expect(fixture.inputsOf('getState')).toHaveLength(1)
  })

  it('says which box is wrong, and blames none of them when the mailbox cannot be reached', async () => {
    const input = { providerId: 'qq', address: 'lin@qq.com', credential: 'abcdefghijklmnop' } as const
    const cases = [['INVALID_INPUT', { field: 'address' }], ['CREDENTIAL_REJECTED', { field: 'credential' }], ['MAILBOX_UNREACHABLE', {}], ['MAILBOX_ALREADY_CONNECTED', {}], ['RUN_IN_PROGRESS', {}]] as const
    for (const [code, field] of cases) {
      const fixture = createFixture({ connectMailbox: async () => fail(code, '连不上') })
      await fixture.settle()
      expect(await fixture.controller.actions.connect(input), code).toEqual({ error: '连不上', ...field })
    }
  })

  it('keeps an unfinished address for this account and form only, including during a failed connection', async () => {
    const state = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const request = delayed()
    const before = createFixture({ connectMailbox: request.read }, state)
    await before.settle()
    before.controller.show({ screen: 'setup', step: 'credential', providerId: 'qq', from: 'setup' })
    before.controller.actions.rememberAddress?.('draft@qq.com')
    const connecting = before.controller.actions.connect({ providerId: 'qq', address: 'draft@qq.com', credential: 'mock-code' })
    before.stop()
    const back = createFixture({}, state, before.memory)
    await back.settle()
    expect(back.memory.addressDraft).toBe('draft@qq.com')
    expect(JSON.stringify(back.memory)).not.toContain('mock-code')
    expect(createMailPageMemory().addressDraft).toBeUndefined()
    back.controller.actions.rememberAddress?.('new@qq.com')
    request.finish(fail('CREDENTIAL_REJECTED', '授权码不正确'))
    await connecting
    expect(back.memory.addressDraft).toBe('new@qq.com')
    back.controller.show({ screen: 'setup', step: 'credential', providerId: 'gmail', from: 'setup' })
    expect(back.memory.addressDraft).toBeUndefined()
    back.stop()
  })

  it('forgets a connection draft after success, including when the form is no longer mounted', async () => {
    const state = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const fixture = createFixture({}, state)
    await fixture.settle()
    fixture.controller.show({ screen: 'setup', step: 'credential', providerId: 'qq', from: 'setup' })
    fixture.controller.actions.rememberAddress?.('draft@qq.com')
    expect(fixture.memory.addressDraft).toBe('draft@qq.com')
    const connecting = fixture.controller.actions.connect({ providerId: 'qq', address: 'draft@qq.com', credential: 'mock-code' })
    fixture.stop()
    await connecting
    expect(fixture.memory.addressDraft).toBeUndefined()
  })

  it('keeps a first connection with its account and rejects another submit from a new controller', async () => {
    const empty = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const input = { providerId: 'gmail', address: 'lin@gmail.com', credential: 'abcdefghijklmnop' } as const
    let finish: (reply: unknown) => void = () => undefined
    const old = createFixture({ connectMailbox: () => new Promise((resolve) => { finish = resolve }) }, empty)
    await old.settle()
    const connecting = old.controller.actions.connect(input)
    old.stop()
    const reopened = createFixture({}, empty, old.memory)
    const other = createFixture({}, empty)
    await reopened.settle()
    expect(reopened.controller.getSnapshot().connecting).toBe('gmail')
    expect(other.controller.getSnapshot().connecting).toBeNull()
    expect((await reopened.controller.actions.connect(input)).error).toContain('正在连接')
    expect(reopened.inputsOf('connectMailbox')).toHaveLength(0)
    finish(fail('CREDENTIAL_REJECTED', '授权码不正确'))
    await connecting
    expect(reopened.controller.getSnapshot().connecting).toBeNull()
    expect(reopened.controller.getSnapshot().connectionFailure).toBe('授权码不正确')
    expect(other.controller.getSnapshot().connectionFailure).toBeNull()
    expect(reopened.toasts).toEqual([])
    expect(other.toasts).toEqual([])
    const retry = reopened.controller.actions.connect(input)
    expect(reopened.controller.getSnapshot()).toMatchObject({ connecting: 'gmail', connectionFailure: null })
    await retry
    expect(reopened.controller.getSnapshot().connectionFailure).toBeNull()
  })

  it('keeps the first form locked until the current session confirms the mailbox state', async () => {
    const empty = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const earlier = delayed()
    const current = delayed()
    const fixture = createFixture({ getState: vi.fn().mockResolvedValueOnce(ok(empty)).mockImplementation(earlier.read) })
    const { controller } = fixture
    await fixture.settle()
    controller.show({ screen: 'setup', step: 'credential', providerId: 'gmail', from: 'setup' })
    controller.reloadState()
    fixture.stop()
    const stop = controller.start({ ...fixture.service, getState: vi.fn().mockImplementation(current.read) })
    earlier.finish(ok(mailState))
    await fixture.settle()
    expect(controller.getSnapshot()).toMatchObject({ state: null, unconfirmedSetup: empty })
    expect((await controller.actions.connect({ providerId: 'gmail', address: 'test@example.invalid', credential: 'mock' })).error).toContain('重新读取')
    expect(fixture.inputsOf('connectMailbox')).toHaveLength(0)
    current.finish(ok(empty))
    await fixture.settle()
    expect(controller.getSnapshot()).toMatchObject({ state: empty, unconfirmedSetup: null })
    stop()
  })

  it('does not apply a late settings reply or start a queued translation on the renewed session', async () => {
    const pending = delayed()
    const fixture = createFixture({ updateSettings: pending.read })
    const { controller, service } = fixture
    await fixture.settle()
    controller.actions.setFiltered('bank', true)
    const translating = controller.actions.translate({ reportId, mailId: 'mia' })
    await fixture.settle()
    fixture.stop()
    const latest = { ...mailState, settings: { ...mailState.settings, revision: mailState.settings.revision + 2 } }
    const stop = controller.start({ ...service, getState: async () => ok(latest) })
    await fixture.settle()
    pending.finish(ok({ ...mailState.settings, revision: mailState.settings.revision + 1 }))
    expect((await translating).error).toContain('未发送')
    expect(fixture.inputsOf('translateMail')).toHaveLength(0)
    expect(controller.getSnapshot().state?.settings).toEqual(latest.settings)
    stop()
  })

  it('does not replace a renewed session with an earlier disconnect snapshot', async () => {
    const pending = delayed()
    const fixture = createFixture({ disconnectMailbox: pending.read })
    await fixture.settle()
    const disconnecting = fixture.controller.actions.disconnect('box-qq')
    fixture.stop()
    const latest = { ...mailState, runningReportId: 'new' }
    const stop = fixture.controller.start({ ...fixture.service, getState: async () => ok(latest) })
    await fixture.settle()
    pending.finish(ok(remaining))
    await disconnecting
    expect(fixture.controller.getSnapshot().state).toEqual(latest)
    stop()
  })

  it('reports a submitted connection failure after renewal without keeping the submitted form', async () => {
    const pending = delayed()
    const fixture = createFixture({ connectMailbox: pending.read }, { ...mailState, enabled: false, mailboxes: [], reports: [] })
    const { controller } = fixture
    await fixture.settle()
    controller.show({ screen: 'setup', step: 'credential', providerId: 'gmail', from: 'setup' })
    const connecting = controller.actions.connect({ providerId: 'gmail', address: 'test@example.invalid', credential: 'mock' })
    fixture.stop()
    const stop = controller.start({ ...fixture.service })
    expect(controller.getSnapshot()).toMatchObject({ state: null, unconfirmedSetup: null, connecting: 'gmail' })
    await fixture.settle()
    pending.finish(fail('CREDENTIAL_REJECTED', '授权码不正确'))
    await connecting
    expect(controller.getSnapshot()).toMatchObject({ connecting: null, connectionFailure: '授权码不正确' })
    expect(fixture.inputsOf('connectMailbox')).toHaveLength(1)
    stop()
  })

  it('ignores an older empty read when the first connection succeeds during a session renewal', async () => {
    const empty = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const connected = { ...empty, mailboxes: [mailState.mailboxes[0]!] }
    let finish: (reply: unknown) => void = () => undefined
    const old = createFixture({ connectMailbox: () => new Promise((resolve) => { finish = resolve }) }, empty)
    await old.settle()
    const connecting = old.controller.actions.connect({ providerId: 'qq', address: 'lin@qq.com', credential: 'abcdefghijklmnop' })
    old.stop()
    let late: (reply: unknown) => void = () => undefined
    const getState = vi.fn<Handler>().mockImplementationOnce(() => new Promise((resolve) => { late = resolve })).mockResolvedValue(ok(connected))
    const current = createFixture({ getState }, empty, old.memory)
    finish(ok(connected.mailboxes[0]))
    await connecting
    late(ok(empty))
    await current.settle()
    expect(current.controller.getSnapshot().state).toEqual(connected)
    expect(current.controller.getSnapshot().connecting).toBeNull()
    expect(current.inputsOf('acceptAndStart')).toEqual([])
  })

  it('keeps a reopened page locked if the reply and both reads are lost during renewal', async () => {
    const empty = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const input = { providerId: 'gmail', address: 'lin@gmail.com', credential: 'abcdefghijklmnop' } as const
    const previous = createFixture({ connectMailbox: async () => { throw new Error('lost') } }, empty)
    await previous.settle()
    const connecting = previous.controller.actions.connect(input)
    previous.stop()
    const reopened = createFixture({ getState: async () => { throw new Error('lost') } }, empty, previous.memory)
    await connecting
    expect(reopened.controller.getSnapshot()).toMatchObject({ state: null, connecting: null })
    expect((await reopened.controller.actions.connect(input)).error).toContain('重新读取')
    expect(reopened.inputsOf('connectMailbox')).toEqual([])
  })

  it('keeps the form locked through the recheck and offers a read, not another connection, if it fails', async () => {
    const empty = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    let finishRead: (reply: unknown) => void = () => undefined
    const getState = vi.fn<Handler>().mockResolvedValueOnce(ok(empty))
      .mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve }))
      .mockResolvedValue(ok({ ...empty, mailboxes: mailState.mailboxes }))
    const fixture = createFixture({ getState }, empty)
    await fixture.settle()
    const connecting = fixture.controller.actions.connect({ providerId: 'qq', address: 'lin@qq.com', credential: 'abcdefghijklmnop' })
    await fixture.settle()
    fixture.controller.show({ screen: 'setup', step: 'choose', providerId: 'qq', from: 'setup' })
    expect(fixture.controller.getSnapshot().connecting).toBe('qq')
    finishRead(fail('SERVER_ERROR', '未能读取'))
    await connecting
    expect(fixture.controller.getSnapshot()).toMatchObject({ state: null, stateFailure: '未能读取', connecting: null })
    fixture.controller.reloadState()
    await fixture.settle()
    expect(fixture.controller.getSnapshot().state?.mailboxes).toEqual(mailState.mailboxes)
    expect(fixture.inputsOf('connectMailbox')).toHaveLength(1)
  })

  it('blocks another connection until a failed recheck confirms that the mailbox is still missing', async () => {
    const empty = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    const getState = vi.fn<Handler>().mockResolvedValueOnce(ok(empty))
      .mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(fail('SERVER_ERROR', '未能读取'))
      .mockResolvedValue(ok(empty))
    const connectMailbox = vi.fn<Handler>().mockRejectedValueOnce(new Error('lost')).mockResolvedValue(fail('MAILBOX_UNREACHABLE', '连不上'))
    const fixture = createFixture({ getState, connectMailbox }, empty)
    const { controller } = fixture
    await fixture.settle()
    const first = controller.actions.connect({ providerId: 'gmail', address: 'lin@gmail.com', credential: 'abcdefghijklmnop' })
    const next = { providerId: 'qq', address: '12345@qq.com', credential: 'ponmlkjihgfedcba' } as const
    controller.show({ screen: 'setup', step: 'credential', providerId: next.providerId, from: 'setup' })
    await first
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(controller.getSnapshot()).toMatchObject({ state: null, stateFailure: expect.stringContaining('未能读取') })
      expect(controller.getSnapshot().unconfirmedSetup).toBe(empty)
      expect((await controller.actions.connect(next)).error).toContain('重新读取')
      controller.reloadState()
      expect((await controller.actions.connect(next)).error).toContain('重新读取')
      await fixture.settle()
    }
    expect(controller.getSnapshot()).toMatchObject({ state: empty, stateFailure: null, unconfirmedSetup: null, view: { providerId: 'qq' } })
    expect(connectMailbox).toHaveBeenCalledTimes(1)
    expect(await controller.actions.connect(next)).toEqual({ error: '连不上' })
    expect(connectMailbox).toHaveBeenCalledTimes(2)
    expect(fixture.inputsOf('acceptAndStart')).toEqual([])
  })

  it('rechecks an uncertain first connection without retrying or starting a report', async () => {
    const empty = { ...mailState, enabled: false, mailboxes: [], reports: [] }
    for (const connectMailbox of [async () => fail('MAILBOX_ALREADY_CONNECTED', '已连接'), async () => { throw new Error('lost') }]) {
      const getState = vi.fn<Handler>().mockResolvedValueOnce(ok(empty)).mockResolvedValue(ok({ ...empty, mailboxes: mailState.mailboxes }))
      const fixture = createFixture({ getState, connectMailbox }, empty)
      await fixture.settle()
      await fixture.controller.actions.connect({ providerId: 'qq', address: 'lin@qq.com', credential: 'abcdefghijklmnop' })
      expect(fixture.controller.getSnapshot().state?.mailboxes).toEqual(mailState.mailboxes)
      expect(fixture.inputsOf('connectMailbox')).toHaveLength(1)
      expect(fixture.inputsOf('acceptAndStart')).toEqual([])
    }
  })

  it('forgets half-written replies to the mail of a mailbox that was disconnected', async () => {
    const fixture = createFixture()
    await fixture.settle()
    const leaving = report.items.find(({ mailId }) => mailId === 'chen')!.mailboxId
    const staying = report.items.find(({ mailboxId }) => mailboxId !== leaving)!.mailId
    for (const mailId of ['chen', staying, 'gone']) fixture.memory.replyWork.change(mailId, (work) => ({ ...work, instruction: '写到一半' }))
    await fixture.controller.actions.disconnect(leaving)
    expect(['chen', staying, 'gone'].map((mailId) => fixture.memory.replyWork.get(mailId).instruction)).toEqual(['', '写到一半', ''])
  })

  it('keeps only the still connected mailbox translation in progress when the page changes', async () => {
    const fixture = createFixture()
    await fixture.settle()
    const { memory } = fixture
    const pending = { status: 'translating' } as const
    for (const id of ['chen', 'mia']) memory.replyWork.change(id, (work) => ({ ...work, translation: pending }))
    fixture.stop()
    const next = createFixture({ getReport: async () => ok(cleaned) }, remaining, memory)
    await next.settle()
    expect(memory.replyWork.get('chen').translation).toBeUndefined()
    expect(memory.replyWork.get('mia').translation).toBe(pending)
    next.stop()
  })

  it('releases completed translations with the mail bodies without clearing reply instructions', async () => {
    const fixture = createFixture()
    await fixture.settle()
    fixture.controller.show({ screen: 'report', reportId, mailId: 'mia' })
    await fixture.settle()
    const { replyWork } = fixture.memory
    replyWork.change('mia', (work) => ({ ...work, instruction: '谢谢', translation: { status: 'ready', value: miaTranslation } }))
    fixture.stop()
    expect(replyWork.get('mia').translation).toBeUndefined()
    expect(replyWork.get('mia').instruction).toBe('谢谢')
  })

  it('drops a disconnected mailbox before reporting a cleanup failure, even if reloading the mixed report fails', async () => {
    const cleanupNotice = '邮箱已断开，部分本机记录未能清理'
    const fixture = createFixture({
      getState: vi.fn().mockResolvedValueOnce(ok(mailState)).mockResolvedValue(ok(remaining)),
      getReport: vi.fn().mockResolvedValueOnce(ok(report)).mockResolvedValueOnce(fail('SERVER_ERROR', '未能读取')).mockResolvedValue(ok(cleaned)),
      disconnectMailbox: async () => fail('SERVER_ERROR', cleanupNotice),
    })
    await fixture.settle()
    fixture.controller.show({ screen: 'report', ...ref })
    await fixture.settle()
    expect(fixture.controller.getSnapshot().body?.mailId).toBe('chen')
    for (const id of ['chen', 'mia']) fixture.memory.replyWork.change(id, (work) => ({ ...work, instruction: '写到一半' }))
    const disconnect = fixture.controller.actions.disconnect('box-qq')
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...remaining, cleanupNotice } })
    expect(fixture.controller.getSnapshot()).toMatchObject({ report: null, body: null, view: { mailId: null } })
    expect(await disconnect).toEqual({ error: cleanupNotice })
    await fixture.settle()
    expect(fixture.controller.getSnapshot()).toMatchObject({ report: null, reportFailure: '未能读取', body: null, state: { cleanupNotice } })
    expect(['chen', 'mia'].map((id) => fixture.memory.replyWork.get(id).instruction)).toEqual(['', '写到一半'])
    fixture.controller.actions.reloadReport()
    fixture.controller.reloadState()
    await fixture.settle()
    expect(fixture.controller.getSnapshot().state?.cleanupNotice).toBeUndefined()
    expect(fixture.controller.getSnapshot().report).toEqual(cleaned)
  })

  it('starts a fresh read without waiting for a disconnected report and ignores its late reply', async () => {
    const prior = delayed()
    const fixture = createFixture({ getReport: vi.fn().mockImplementationOnce(prior.read).mockResolvedValue(ok(cleaned)), disconnectMailbox: async () => ok(remaining) })
    await fixture.settle()
    await fixture.controller.actions.disconnect('box-qq')
    await fixture.settle()
    expect(fixture.controller.getSnapshot().report).toEqual(cleaned)
    prior.finish(ok(report))
    await fixture.settle()
    expect(fixture.controller.getSnapshot().report).toEqual(cleaned)
  })

  it('rejects a stale mixed report even when it comes back from a fresh read', async () => {
    const fixture = createFixture({
      getReport: vi.fn().mockResolvedValueOnce(ok(report)).mockResolvedValueOnce(ok(report)).mockResolvedValue(ok(cleaned)),
      disconnectMailbox: async () => ok(remaining),
    })
    await fixture.settle()
    await fixture.controller.actions.disconnect('box-qq')
    await fixture.settle()
    const snapshot = fixture.controller.getSnapshot()
    expect(snapshot.report).toBeNull()
    expect(snapshot.reportFailure).toBeTruthy()
    expect(fixture.inputsOf('getReport')).toHaveLength(2)
    fixture.controller.actions.reloadReport()
    await fixture.settle()
    expect(fixture.controller.getSnapshot().report).toEqual(cleaned)
  })

  it('ignores late state, body and mutation results after disconnecting without a state event', async () => {
    const initial = delayed()
    const body = delayed()
    const changed = delayed()
    const fixture = createFixture({
      getState: vi.fn().mockResolvedValueOnce(ok(mailState)).mockImplementation(initial.read),
      getReport: vi.fn().mockResolvedValueOnce(ok(report)).mockResolvedValue(ok(cleaned)),
      readMail: body.read, changeMail: changed.read, disconnectMailbox: async () => ok(remaining),
    })
    await fixture.settle()
    fixture.controller.reloadState()
    fixture.controller.show({ screen: 'report', ...ref })
    fixture.controller.actions.setDone(ref, true)
    await fixture.controller.actions.disconnect('box-qq')
    await fixture.settle()
    initial.finish(ok(mailState))
    body.finish(ok(mailBodies.chen))
    changed.finish(ok(report))
    await fixture.settle()
    expect(fixture.controller.getSnapshot()).toMatchObject({ state: remaining, report: cleaned, body: null, view: { mailId: null } })
    expect(fixture.inputsOf('readMail')).toEqual([ref])
  })

  it('does not return a draft or translation from a mailbox disconnected while waiting', async () => {
    const draft = delayed()
    const translation = delayed()
    const fixture = createFixture({ draftReply: draft.read, translateMail: translation.read, disconnectMailbox: async () => ok(remaining), getReport: vi.fn().mockResolvedValueOnce(ok(report)).mockResolvedValue(ok(cleaned)) })
    await fixture.settle()
    const source = { instruction: '好的' }
    const writing = fixture.controller.actions.draftReply(ref, source)
    const translating = fixture.controller.actions.translate(ref)
    await fixture.settle()
    await fixture.controller.actions.disconnect('box-qq')
    // 同一邮箱重连后仍会读到同一编号，旧请求依然不能写回。
    fixture.hear({ type: 'state', sessionRevision: 1, state: mailState })
    fixture.hear({ type: 'report', sessionRevision: 1, report })
    draft.finish(ok(sampleDraft(ref.mailId, source)))
    translation.finish(ok(miaTranslation))
    expect((await writing).data).toBeUndefined()
    expect((await translating).data).toBeUndefined()
  })

  it('clears only the disconnected drafts when confirmation arrives after leaving the page', async () => {
    const answer = delayed()
    const fixture = createFixture({ disconnectMailbox: answer.read })
    await fixture.settle()
    for (const id of ['chen', 'mia']) fixture.memory.replyWork.change(id, (work) => ({ ...work, instruction: '写到一半' }))
    const disconnect = fixture.controller.actions.disconnect('box-qq')
    fixture.stop()
    expect([...fixture.memory.draftOwners.keys()].sort()).toEqual(['chen', 'mia'])
    answer.finish(ok(remaining))
    await disconnect
    expect(['chen', 'mia'].map((id) => fixture.memory.replyWork.get(id).instruction)).toEqual(['', '写到一半'])
  })

  it('does not apply a late disconnect acknowledgement to the next connection of the same mailbox', async () => {
    const answer = delayed()
    const fixture = createFixture({ disconnectMailbox: answer.read })
    await fixture.settle()
    const disconnect = fixture.controller.actions.disconnect('box-qq')
    fixture.hear({ type: 'state', sessionRevision: 1, state: remaining })
    fixture.hear({ type: 'state', sessionRevision: 1, state: mailState })
    fixture.hear({ type: 'report', sessionRevision: 1, report })
    fixture.memory.replyWork.change('chen', (work) => ({ ...work, instruction: '重连后写的' }))
    answer.finish(ok(remaining))
    await disconnect
    expect(fixture.memory.replyWork.get('chen').instruction).toBe('重连后写的')
    expect(fixture.controller.getSnapshot().state?.mailboxes).toEqual(mailState.mailboxes)
  })

  it('keeps a connected mailbox intact if the disconnect was not committed', async () => {
    const fixture = createFixture({ disconnectMailbox: async () => fail('SERVER_ERROR', '保存失败') })
    await fixture.settle()
    fixture.memory.replyWork.change('chen', (work) => ({ ...work, instruction: '保留' }))
    expect(await fixture.controller.actions.disconnect('box-qq')).toEqual({ error: '保存失败' })
    expect(fixture.controller.getSnapshot().report).toEqual(report)
    expect(fixture.memory.replyWork.get('chen').instruction).toBe('保留')
  })

  it('hides unconfirmed mail when both the disconnect reply and the next state are lost', async () => {
    const fixture = createFixture({
      disconnectMailbox: async () => { throw new Error('lost') },
      getState: vi.fn().mockResolvedValueOnce(ok(mailState)).mockRejectedValueOnce(new Error('lost')).mockResolvedValue(ok(remaining)),
      getReport: vi.fn().mockResolvedValueOnce(ok(report)).mockResolvedValue(ok(cleaned)),
    })
    await fixture.settle()
    fixture.controller.show({ screen: 'report', ...ref })
    await fixture.settle()
    await fixture.controller.actions.disconnect('box-qq')
    expect(fixture.controller.getSnapshot()).toMatchObject({ state: null, report: null, body: null, stateFailure: '未能读取，请重试' })
    fixture.controller.reloadState()
    await fixture.settle()
    fixture.hear({ type: 'report', sessionRevision: 1, report })
    expect(fixture.controller.getSnapshot()).toMatchObject({ state: remaining, report: cleaned, body: null })
  })

  it('keeps a late pre-disconnect read out of the next unconfirmed first connection', async () => {
    const before = delayed()
    const empty = { ...mailState, enabled: false, mailboxes: [], reports: [], reminders: [] }
    const connected = { ...empty, mailboxes: [mailState.mailboxes[0]!] }
    const getState = vi.fn<Handler>().mockResolvedValueOnce(ok(mailState)).mockImplementationOnce(before.read)
      .mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(ok(empty))
      .mockRejectedValueOnce(new Error('lost')).mockResolvedValue(ok(connected))
    const { controller, settle, inputsOf } = createFixture({ getState, disconnectMailbox: async () => { throw new Error('lost') } })
    await settle()
    controller.show({ screen: 'report', ...ref })
    await settle()
    expect(controller.getSnapshot().body?.mailId).toBe(ref.mailId)
    controller.reloadState()
    await controller.actions.disconnect('box-qq')
    expect(controller.getSnapshot()).toMatchObject({ state: null, report: null, body: null, unconfirmedSetup: null })
    controller.reloadState()
    await settle()
    controller.show({ screen: 'setup', step: 'credential', providerId: 'qq', from: 'setup' })
    const input = { providerId: 'qq', address: 'test@example.invalid', credential: 'mock' } as const
    await controller.actions.connect(input)
    before.finish(ok(mailState))
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ state: null, unconfirmedSetup: empty, report: null, body: null })
    expect((await controller.actions.connect(input)).error).toContain('重新读取')
    expect(inputsOf('connectMailbox')).toHaveLength(1)
    controller.reloadState()
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ state: connected, unconfirmedSetup: null, stateFailure: null })
    expect(inputsOf('acceptAndStart')).toEqual([])
  })

  it('asks for another model only with the confirmation the page collected', async () => {
    const fixture = createFixture()
    await fixture.settle()
    fixture.controller.actions.rerun(reportId, report.aiFamily!)
    fixture.controller.actions.rerun(reportId, 'grok')
    await fixture.settle()
    expect(fixture.inputsOf('rerun')).toEqual([expect.not.objectContaining({ switchConfirmed: true }), expect.objectContaining({ aiFamily: 'grok', switchConfirmed: true })])
  })

  it('hands results of drafts and translations back to the page', async () => {
    const fixture = createFixture()
    await fixture.settle()
    fixture.controller.show({ screen: 'report', reportId: null, mailId: 'mia' })
    await fixture.settle()
    expect(await fixture.controller.actions.draftReply({ reportId, mailId: 'mia' }, { instruction: '好的' })).toEqual({ error: '未收到结果' })
    await fixture.controller.actions.translate({ reportId, mailId: 'mia' })
    expect(fixture.controller.getSnapshot().body?.translation).toEqual(miaTranslation)
  })

  it('offers no clipboard reader and forwards only the requested site and page', async () => {
    const openWebmail = vi.fn(async () => ok(null))
    const fixture = createFixture({ openWebmail })
    await fixture.settle()
    expect(fixture.controller.actions).not.toHaveProperty('readClipboard')
    fixture.controller.actions.openWebmail('netease', 'credential-yeah')
    expect(openWebmail.mock.calls).toEqual([[{ providerId: 'netease', page: 'credential-yeah' }]])
    expect(fixture.toasts).toEqual([])
  })

  it('reports page presence and acknowledges only the expired report the customer confirmed', async () => {
    const fixture = createFixture({}, { ...mailState, reminders: [{ ...quoteReminder, mail: null }, { ...photoReminder, mail: null }] })
    await fixture.settle()
    expect(fixture.inputsOf('getState')).toEqual([{ viewingMail: true }])
    const first = fixture.dismiss()
    expect(first?.actionLabel).toBe('知道了')
    first?.onAction?.()
    await fixture.settle()
    fixture.stop()
    fixture.toasts[1]!.onAction?.()
    await fixture.settle()
    expect(fixture.inputsOf('getState')).toEqual([{ viewingMail: true }, { seenReminderId: 'chen' }, { viewingMail: false }])
  })

  it('acknowledges a reminder opened from a cached body without reading the same body twice', async () => {
    const fixture = createFixture()
    await fixture.settle()
    fixture.controller.show({ screen: 'report', ...ref })
    await fixture.settle()
    expect(fixture.controller.getSnapshot().body?.mailId).toBe(ref.mailId)
    fixture.controller.show({ screen: 'report', reportId, mailId: null })
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: quoteReminder })
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...mailState, reminders: [quoteReminder] } })
    fixture.dismiss()?.onAction?.()
    await fixture.settle()
    expect(fixture.controller.getSnapshot().body?.mailId).toBe(ref.mailId)
    expect(fixture.inputsOf('readMail')).toEqual([ref])
    expect(fixture.inputsOf('getState')).toContainEqual({ seenReminderId: ref.mailId })
    fixture.stop()
  })

  it('tells about a reminder once, also one that came while the page was closed', async () => {
    const reminder = { reminderId: 'chen', summary: '报价', dueDate: '2027-01-02', mail: ref }
    const fixture = createFixture({}, { ...mailState, reminders: [reminder] })
    await fixture.settle()
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder })
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: { ...reminder, reminderId: 'old', mail: null } })
    expect(fixture.toasts.map(({ text }) => text)).toEqual(['报价，1 月 2 日到期', '报价，1 月 2 日到期。原汇报已清理，请到邮箱中查看'])
    fixture.toasts[0]!.onAction?.()
    expect(fixture.controller.getSnapshot().view).toEqual({ screen: 'report', ...ref })
  })

  it('shows each due mail in order even when the summaries match and a live reminder follows the snapshot', async () => {
    const sameSummary = { ...photoReminder, summary: quoteReminder.summary }
    const fixture = createFixture({}, { ...mailState, reminders: [quoteReminder, sameSummary] })
    await fixture.settle()
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: sameSummary })
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: { ...quoteReminder, reminderId: 'old', mail: null } })
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: { ...quoteReminder, reminderId: 'rent', mail: { reportId, mailId: 'rent' } } })
    for (const mail of [quoteReminder.mail, sameSummary.mail]) {
      const shown = fixture.dismiss()
      expect(shown?.actionLabel).toBe('查看')
      shown?.onAction?.()
      expect(fixture.controller.getSnapshot().view).toEqual({ screen: 'report', ...mail })
    }
    expect(fixture.dismiss()?.text).toContain('原汇报已清理')
    fixture.dismiss()?.onAction?.()
    expect(fixture.controller.getSnapshot().view).toEqual({ screen: 'report', reportId, mailId: 'rent' })
    expect(fixture.dismiss()).toBeUndefined()
    fixture.stop()
  })

  it('withdraws displayed and queued reminders on disconnect and accepts the same mail on reconnection', async () => {
    const fixture = createFixture({ disconnectMailbox: async () => ok(remaining) })
    await fixture.settle()
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: quoteReminder })
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: { ...quoteReminder, reminderId: 'old', mail: null } })
    await fixture.controller.actions.disconnect('box-qq')
    expect(fixture.dismiss()).toBeUndefined()
    fixture.hear({ type: 'state', sessionRevision: 1, state: mailState })
    fixture.toasts[0]!.onAction?.()
    expect(fixture.controller.getSnapshot().view).toMatchObject({ mailId: null })
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: quoteReminder })
    expect(fixture.dismiss()?.text).toBe('报价，1 月 2 日到期')
    fixture.stop()
  })

  it('waits for the unsaved text guard before opening mail and rechecks the session after confirmation', async () => {
    const fixture = createFixture({}, { ...mailState, reminders: [quoteReminder, photoReminder] })
    await fixture.settle()
    fixture.controller.show({ screen: 'settings' })
    fixture.leave.mockImplementation(() => undefined)
    fixture.dismiss()?.onAction?.()
    expect(fixture.controller.getSnapshot().view).toEqual({ screen: 'settings' })
    expect(fixture.leave).toHaveBeenCalledTimes(1)
    fixture.leave.mock.calls[0]![0]()
    expect(fixture.controller.getSnapshot().view).toEqual({ screen: 'report', ...ref })
    fixture.dismiss()?.onAction?.()
    expect(fixture.leave).toHaveBeenCalledTimes(2)
    expect(fixture.controller.getSnapshot().view).toEqual({ screen: 'report', ...ref })
    fixture.stop()
    fixture.leave.mock.calls[1]![0]()
    expect(fixture.memory.view).toEqual({ screen: 'report', ...ref })
  })

  it('forgets a previously dismissed mail when a disconnect is confirmed by the state event', async () => {
    const fixture = createFixture({}, { ...mailState, reminders: [quoteReminder] })
    await fixture.settle()
    fixture.dismiss()
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...remaining, cleanupNotice: '请重试清理' } })
    fixture.hear({ type: 'state', sessionRevision: 1, state: mailState })
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: quoteReminder })
    expect(fixture.dismiss()?.text).toBe('报价，1 月 2 日到期')
    fixture.stop()
  })

  it('ignores late reminders after the last mailbox disconnects or the session ends', async () => {
    const fixture = createFixture()
    await fixture.settle()
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...mailState, enabled: false, mailboxes: [], reports: [] } })
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: quoteReminder })
    expect(fixture.toasts).toEqual([])
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...mailState, reminders: [quoteReminder] } })
    expect(fixture.toasts).toHaveLength(1)
    fixture.stop()
    fixture.hear({ type: 'reminder', sessionRevision: 1, reminder: quoteReminder })
    expect(fixture.dismiss()).toBeUndefined()
    expect(fixture.toasts).toHaveLength(1)
  })

  it('hides reminders until the status of a lost disconnect is confirmed', async () => {
    const state = { ...mailState, reminders: [quoteReminder] }
    const fixture = createFixture({
      disconnectMailbox: async () => { throw new Error('lost') },
      getState: vi.fn().mockResolvedValueOnce(ok(state)).mockRejectedValueOnce(new Error('lost')).mockResolvedValue(ok(state)),
    })
    await fixture.settle()
    await fixture.controller.actions.disconnect('box-qq')
    expect(fixture.dismiss()).toBeUndefined()
    fixture.controller.reloadState()
    await fixture.settle()
    expect(fixture.dismiss()?.text).toBe('报价，1 月 2 日到期')
    fixture.stop()
  })

  it('handles a message click on the open mail page only for a pending reminder in the same session', async () => {
    const state = { ...mailState, reminders: [{ ...quoteReminder, mail: null }, photoReminder] }
    const fixture = createFixture({}, state)
    await fixture.settle()
    fixture.dismiss()
    fixture.dismiss()
    fixture.stop()

    const domains = {}
    const request = mailReminderRequest(domains)
    const stop = fixture.controller.start(fixture.service, request)
    await fixture.settle()
    mailReminderRequest({}).ask('chen')
    expect(fixture.dismiss()).toBeUndefined()
    mailReminderRequest(domains).ask('chen')
    const reopened = fixture.dismiss()
    expect(reopened?.text).toContain('报价')
    expect(reopened?.actionLabel).toBe('知道了')
    reopened?.onAction?.()
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...state, reminders: [photoReminder] } })
    request.ask('chen')
    expect(fixture.dismiss()).toBeUndefined()
    expect(request.take()).toBeNull()
    stop()
    request.ask('mia')
    expect(fixture.dismiss()).toBeUndefined()
    expect(request.take()).toBe('mia')
  })

  it('withdraws a queued reminder when its message has already been read from the report', async () => {
    const fixture = createFixture({}, { ...mailState, reminders: [quoteReminder, photoReminder] })
    await fixture.settle()
    fixture.controller.show({ screen: 'report', ...photoReminder.mail })
    await fixture.settle()
    fixture.hear({ type: 'state', sessionRevision: 1, state: { ...mailState, reminders: [quoteReminder] } })
    const first = fixture.dismiss()
    expect(first?.text).toContain('报价')
    first?.onAction?.()
    expect(fixture.dismiss()).toBeUndefined()
    fixture.stop()
  })

  it('keeps dismissed reminders per account and restores unshown ones after leaving the page', async () => {
    const state = { ...mailState, reminders: [quoteReminder, photoReminder] }
    const fixture = createFixture({}, state)
    await fixture.settle()
    fixture.dismiss()
    fixture.stop()
    expect(fixture.dismiss()).toBeUndefined()
    fixture.toasts[1]!.onAction?.()
    expect(fixture.memory.view).toMatchObject({ mailId: null })
    const reopened = createFixture({}, state, fixture.memory)
    await reopened.settle()
    expect(reopened.toasts.map(({ text }) => text)).toEqual(['照片，1 月 2 日到期'])
    reopened.stop()
    const another = createFixture({}, state)
    await another.settle()
    expect(another.toasts).toHaveLength(2)
    another.stop()
  })
})

describe('mail page', () => {
  const bridge = { domains: { list: async () => ok({ ready: ['mail'], failed: [] }), forSession: () => ({ mail: { getState: async () => ok(mailState), subscribe: () => () => undefined } }) as unknown as UiDomainApis } } as unknown as XingmangUiBridgeApi
  const signedIn = { ...createInitialHostState(), phase: 'signed-in' as const, authenticated: true, accountName: '示例', accountUserId: 7, sessionRevision: 4 }
  const draw = (readyDomains: readonly string[], state: HostUiState = signedIn) => renderToStaticMarkup(<HostApp bridge={bridge} pages={[mailPage]} initialState={state} initialReadyDomains={readyDomains} initialPageId="mail" />)

  it('has an entry only while the main process serves mail, under the name the app center uses', () => {
    expect(draw(['mail'])).toContain('正在读取')
    expect(draw(['mail'])).toContain(APP_CENTER_DISPLAY_NAMES.mail)
    expect(draw([])).not.toContain(APP_CENTER_DISPLAY_NAMES.mail)
    expect(mailPage.entry).toEqual({ label: APP_CENTER_DISPLAY_NAMES.mail, icon: 'mail-open' })
  })

  it('does not ask to sign in while the sign-in is being restored', () => {
    const html = draw(['mail'], { ...signedIn, phase: 'restoring', authenticated: false, restoringMessage: '网络恢复后将自动登录' })
    expect(html).toContain('连上后自动登录')
    expect(html).not.toContain('请先登录')
  })

  it('says before agreeing where the mail goes and what is not promised', () => {
    const text = describeDisclosure('Claude')
    expect(text).toBe('未过滤的邮件，标题和正文将经星芒服务器发送给 Claude 分析。发件人和收件时间不会发送。生成回信草稿或翻译时，会再发送一次该邮件。自动过滤无法保证识别全部隐私邮件。可以随时关闭并删除本机的汇报。')
  })
})
