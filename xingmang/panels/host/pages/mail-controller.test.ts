import { describe, expect, it, vi } from 'vitest'
import { mailBodies, mailState, todayReport as report } from '../../fixtures/mail'
import { confirmMailMark } from '../../pages/mail/MailReader'
import type { ToastMessage } from '../../ui/Toast'
import { createMailController, createMailPageMemory, type MailApi } from './mail-controller'

const { reportId } = report
const ref = { reportId, mailId: 'chen' }

function ok<T>(data: T) {
  return { ok: true as const, data }
}

function fail(customerMessage: string) {
  return { ok: false as const, error: { code: 'NOT_AVAILABLE_FOR_MAIL' as const, customerMessage, retryable: false } }
}

function delayed<T = Awaited<ReturnType<MailApi['changeMail']>>>() {
  let finish: (value: T) => void = () => undefined
  const reply = new Promise<T>((resolve) => { finish = resolve })
  return { read: () => reply, finish }
}

function createFixture({ changeMail, getState = async () => ok(mailState) }: Partial<Pick<MailApi, 'changeMail' | 'getState'>>) {
  const change = vi.fn<MailApi['changeMail']>(changeMail)
  const api = {
    getState,
    getReport: async () => ok(report),
    readMail: async ({ mailId }) => ok(mailBodies[mailId]!),
    changeMail: change,
    subscribe: () => () => undefined,
  } satisfies Partial<MailApi>
  const toasts: ToastMessage[] = []
  const controller = createMailController({
    api: api as unknown as MailApi, memory: createMailPageMemory(), leave: (open) => open(),
    writeClipboard: async () => undefined, notify: (message) => toasts.push(message), openRecharge: () => {},
  })
  return {
    controller, change, toasts, stop: controller.start(),
    async settle() { await vi.waitFor(() => expect(controller.getSnapshot().report).toBe(report)) },
  }
}

describe('mail reminder receipts', () => {
  const reminder = { reminderId: ref.mailId, summary: '报价', dueDate: '2027-01-02', mail: null }
  const seen = { seenReminderId: ref.mailId }

  it('sends one pending receipt per reminder even when two messages have the same summary', async () => {
    const pending = delayed<Awaited<ReturnType<MailApi['getState']>>>()
    const reminders = [reminder, { ...reminder, reminderId: 'mia' }]
    const getState = vi.fn<MailApi['getState']>().mockResolvedValueOnce(ok({ ...mailState, reminders }))
      .mockImplementationOnce(pending.read).mockResolvedValue(ok(mailState))
    const fixture = createFixture({ getState })
    await fixture.settle()
    const [first, second] = fixture.toasts
    first!.onAction!()
    second!.onAction!()
    await Promise.resolve()
    first!.onAction!()
    expect(getState.mock.calls).toEqual([[{ viewingMail: true }], [seen], [{ seenReminderId: 'mia' }]])
    pending.finish(ok(mailState))
    fixture.stop()
  })

  it('shares a cached mail receipt with the reminder action and allows a retry after a lost reply', async () => {
    const state = { ...mailState, reminders: [{ ...reminder, mail: ref }] }
    const getState = vi.fn<MailApi['getState']>().mockResolvedValueOnce(ok(state))
      .mockRejectedValueOnce(new Error('lost')).mockResolvedValue(ok(mailState))
    const fixture = createFixture({ getState })
    await fixture.settle()
    const view = { screen: 'report' as const, ...ref }
    fixture.controller.show(view)
    await vi.waitFor(() => expect(fixture.controller.getSnapshot().body?.mailId).toBe(ref.mailId))
    fixture.controller.show({ screen: 'report', reportId, mailId: null })
    fixture.toasts[0]!.onAction!()
    fixture.controller.show(view)
    await vi.waitFor(() => expect(fixture.toasts[1]?.text).toBe('没能保存查看记录，下次还会提醒'))
    expect(getState.mock.calls).toEqual([[{ viewingMail: true }], [seen]])
    fixture.controller.show(view)
    expect(getState.mock.calls).toEqual([[{ viewingMail: true }], [seen], [seen]])
    fixture.stop()
  })
})

describe('mail mark confirmation', () => {
  it('waits before closing and offering undo, then reports an undo failure without reverting the saved mark', async () => {
    const changed = delayed()
    const fixture = createFixture({ changeMail: vi.fn().mockImplementationOnce(changed.read).mockResolvedValue(fail('撤销失败')) })
    const { controller, toasts } = fixture
    await fixture.settle()
    controller.show({ screen: 'report', ...ref })
    const close = vi.fn(() => controller.show({ screen: 'report', reportId, mailId: null }))
    const pending = confirmMailMark((done) => controller.actions.setDone(ref, done), '已标记', (notice) => toasts.push(notice), close)
    expect(close).not.toHaveBeenCalled()
    expect(toasts).toEqual([])
    changed.finish(ok({ ...report, items: report.items.map((mail) => mail.mailId === ref.mailId ? { ...mail, done: true } : mail) }))
    await pending
    expect(close).toHaveBeenCalledTimes(1)
    expect(toasts[0]).toMatchObject({ text: '已标记', actionLabel: '撤销' })
    controller.show({ screen: 'report', reportId, mailId: 'mia' })
    toasts[0]?.onAction?.()
    expect(fixture.change).toHaveBeenLastCalledWith({ ...ref, change: { kind: 'done', done: false } })
    await vi.waitFor(() => expect(toasts[1]?.text).toBe('撤销失败'))
    expect(controller.getSnapshot().report?.items[0]?.done).toBe(true)
    expect(controller.getSnapshot().view).toMatchObject({ mailId: 'mia' })
    fixture.stop()
    toasts[0]?.onAction?.()
    expect(fixture.change).toHaveBeenCalledTimes(2)
  })

  it('keeps a later reading open and directs the sender undo to the original mail', async () => {
    const changed = delayed()
    const fixture = createFixture({ changeMail: vi.fn().mockImplementationOnce(changed.read).mockResolvedValue(ok(report)) })
    const { controller, toasts } = fixture
    await fixture.settle()
    const target = { reportId, mailId: 'o1' }
    controller.show({ screen: 'report', ...target })
    const close = vi.fn()
    const pending = confirmMailMark((important) => controller.actions.setImportant(target, important), '已标为重要', (notice) => toasts.push(notice), close)
    controller.show({ screen: 'report', ...ref })
    expect(toasts).toEqual([])
    changed.finish(ok({ ...report, items: report.items.map((mail) => mail.mailId === target.mailId ? { ...mail, importantSender: true, bucket: 'reply' as const } : mail) }))
    await pending
    expect(close).not.toHaveBeenCalled()
    expect(toasts[0]).toMatchObject({ text: '已标为重要', actionLabel: '撤销' })
    toasts[0]?.onAction?.()
    expect(fixture.change).toHaveBeenLastCalledWith({ ...target, change: { kind: 'important-sender', important: false } })
    await vi.waitFor(() => expect(controller.getSnapshot().marking.size).toBe(0))
    expect(controller.getSnapshot()).toMatchObject({ report, view: { mailId: ref.mailId } })
    fixture.stop()
  })

  it('waits for a single confirmed mark and never closes a later reading of the same mail', async () => {
    const changed = delayed()
    const fixture = createFixture({ changeMail: changed.read })
    const { controller } = fixture
    await fixture.settle()
    controller.show({ screen: 'report', ...ref })
    const first = controller.actions.setDone(ref, true)
    const duplicate = controller.actions.setDone(ref, true)
    expect(fixture.change).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().marking.has(ref.mailId)).toBe(true)
    expect(controller.getSnapshot().report?.items[0]?.done).toBe(false)
    expect(fixture.toasts).toEqual([])
    controller.show({ screen: 'report', reportId, mailId: 'mia' })
    controller.show({ screen: 'report', ...ref })
    changed.finish(ok({ ...report, items: report.items.map((mail) => mail.mailId === ref.mailId ? { ...mail, done: true } : mail) }))
    expect(await first).toMatchObject({ sameView: false })
    expect(await duplicate).toBeNull()
    expect(controller.getSnapshot().report?.items[0]?.done).toBe(true)
    expect(controller.getSnapshot().marking.has(ref.mailId)).toBe(false)
    fixture.stop()
  })

  it.each([null, 'o1'])('keeps the sender failure visible without changing the list or reader (%s)', async (mailId) => {
    const message = '这封邮件没有发件地址，无法标记'
    const fixture = createFixture({ changeMail: async () => fail(message) })
    const { controller } = fixture
    await fixture.settle()
    const view = { screen: 'report' as const, reportId, mailId }
    controller.show(view)
    const close = vi.fn()
    await confirmMailMark((important) => controller.actions.setImportant({ reportId, mailId: 'o1' }, important), '已标为重要', (notice) => fixture.toasts.push(notice), mailId ? close : undefined)
    expect(close).not.toHaveBeenCalled()
    expect(controller.getSnapshot()).toMatchObject({ view, report, markFailure: { mailId: 'o1', message } })
    expect(fixture.toasts).toEqual([])
    controller.show({ screen: 'report', ...ref })
    expect(controller.getSnapshot().markFailure).toBeNull()
    fixture.stop()
  })

  it('allows retry after a lost reply and expires the undo when the session ends', async () => {
    const fixture = createFixture({ changeMail: vi.fn().mockRejectedValueOnce(new Error('private')).mockResolvedValue(ok(report)) })
    const { controller } = fixture
    await fixture.settle()
    controller.show({ screen: 'report', ...ref })
    expect(await controller.actions.setDone(ref, true)).toBeNull()
    expect(controller.getSnapshot().markFailure?.message).toBe('操作未完成，请重试')
    const saved = await controller.actions.setDone(ref, true)
    expect(saved?.sameView).toBe(true)
    expect(saved?.signal?.aborted).toBe(false)
    expect(controller.getSnapshot().markFailure).toBeNull()
    fixture.stop()
    expect(saved?.signal?.aborted).toBe(true)
  })

  it('ignores late mark replies from an earlier login even with the same mail id', async () => {
    const changed = delayed()
    const fixture = createFixture({ changeMail: changed.read })
    const { controller } = fixture
    await fixture.settle()
    const request = controller.actions.setImportant({ reportId, mailId: 'o1' }, true)
    fixture.stop()
    const stop = controller.start()
    await fixture.settle()
    changed.finish(fail('旧账号的错误'))
    expect(await request).toBeNull()
    expect(controller.getSnapshot().markFailure).toBeNull()
    expect(fixture.toasts).toEqual([])
    stop()
  })
})
