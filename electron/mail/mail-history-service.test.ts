import { describe, expect, it } from 'vitest'
import { recordHandover, trimHistory } from './mail-history'
import type { StoredMailHistory } from './mail-records'
import { storedMail } from './mail-records.test-support'
import { answerNormally, createFakeDisk, createMailBench, mailFrom, nextRequestId, unwrap, type MailBench } from './mail-service.test-support'
import { MailStoreError } from './mail-store'

const HOUR = 3_600_000
const longText = '字'.repeat(4_500)

async function eveningInbox(count = 1, text?: string) {
  const bench = await createMailBench({ now: new Date(2026, 11, 23, 22) })
  bench.servers.qq.options.mails = Array.from({ length: count }, (_, index) =>
    mailFrom(index + 1, new Date(bench.clock.getTime() - (count - index) * 60_000), text ? { text } : {}))
  await bench.connect()
  return bench
}

async function setKeywords(bench: MailBench, ...blockedKeywords: string[]) {
  const { settings } = unwrap(await bench.service.getState())
  unwrap(await bench.service.updateSettings({ expectedRevision: settings.revision, blockedKeywords }))
}

function hideFirstBody(bench: MailBench) {
  bench.servers.qq.options.answer = (command, parameters) =>
    command === 'UID FETCH' && parameters.startsWith('1 ') && parameters.includes('BODY.PEEK[1]') ? 'OK done' : undefined
}

async function recheckSentMail(bench: MailBench) {
  expect(await bench.accept()).toMatchObject({ items: [{ summary: '处理 茶杯 1' }] })
  await setKeywords(bench, '茶杯')
  expect(await bench.runNow()).toMatchObject({ filtered: { custom: 1 }, items: [] })
  await setKeywords(bench)
  hideFirstBody(bench)
}

async function expectNoResendTomorrow(bench: MailBench) {
  delete bench.servers.qq.options.answer
  await bench.advance(11 * HOUR)
  expect(await bench.latest()).toMatchObject({ date: '2026-12-24', receivedCount: 1, skippedCount: 0 })
  expect(bench.model.calls).toHaveLength(1)
}

describe('mail history across an interrupted rule recheck', () => {
  it('imports the previous format before replacing reports, including handovers only found in rechecks', async () => {
    const bench = await eveningInbox(2)
    await bench.accept()
    await bench.service.dispose()
    const files = new Map(bench.disk.files)
    for (const [path, data] of files) {
      if (path.endsWith('/history')) files.delete(path)
      if (!path.includes('/reports/')) continue
      const report = JSON.parse(data)
      report.rechecks = report.mails.map(({ mailId, mailboxId }: { mailId: string; mailboxId: string }) => ({ mailId, mailboxId, wasSent: true }))
      files.set(path, JSON.stringify({ ...report, mails: [] }))
    }
    const disk = { ...createFakeDisk(), files }
    const upgraded = await createMailBench({ disk, servers: bench.servers, now: bench.clock })
    await upgraded.service.dispose()
    for (const path of files.keys()) if (path.includes('/reports/')) files.delete(path)
    const next = await createMailBench({ disk, servers: bench.servers, now: bench.clock })
    expect(await next.runNow()).toMatchObject({ receivedCount: 2, rerun: { mayHaveCharged: true } })
    expect(next.model.calls).toHaveLength(0)
  })

  it('keeps IDs beyond 60 days but no reply text or edits after a disconnect', async () => {
    const bench = await eveningInbox()
    const { reportId, items: [mail] } = await bench.accept()
    unwrap(await bench.service.draftReply({ reportId, mailId: mail!.mailId, source: { instruction: '可以安排' } }))
    unwrap(await bench.service.disconnectMailbox({ mailboxId: mail!.mailboxId }))
    const history = () => [...bench.disk.files].find(([path]) => path.endsWith('/history'))![1]
    expect(history()).toContain(mail!.mailId)
    expect(history()).not.toMatch(/可以安排|茶杯|您好|example.test/)
    await bench.service.dispose()
    const after = async (days: number) => {
      const now = new Date(bench.clock.getTime() + days * 24 * HOUR)
      const reopened = await createMailBench({ disk: bench.disk, now })
      await reopened.service.dispose()
    }
    await after(59)
    expect(history()).toContain(mail!.mailId)
    await after(60)
    expect(history()).toContain(mail!.mailId)
    await after(366)
    expect(history()).toContain(mail!.mailId)
    expect(history()).not.toMatch(/可以安排|茶杯|您好|example.test/)
  })

  it('keeps the last 5000 distinct handovers in submission order, including after a clock reset', () => {
    const mail = storedMail('new')
    const handovers = Array.from({ length: 5_003 }, (_, i) => ({
      mailId: `message-${i}`, mailboxId: mail.mailboxId, day: 22_000 - i, status: 'sent' as const,
    }))
    const previous: StoredMailHistory = { version: 1, handovers, edits: [] }
    const kept = trimHistory(previous, 22_000)
    expect(kept.handovers).toHaveLength(5_000)
    expect(kept.handovers[0]?.mailId).toBe('message-3')
    const next = recordHandover(kept, [{ ...mail, mailId: 'message-3' }, mail], 1)
    expect(next.handovers).toHaveLength(5_000)
    expect(next.handovers[0]?.mailId).toBe('message-5')
    expect(next.handovers.slice(-2).map((entry) => entry.mailId)).toEqual(['message-3', mail.mailId])
  })

  it('does not let a previously evicted ID in an older report displace a recent handover', async () => {
    const bench = await eveningInbox()
    const { items: [mail] } = await bench.accept()
    await bench.service.dispose()
    const { files } = bench.disk
    const path = [...files.keys()].find((key) => key.endsWith('/history'))!
    const handovers = Array.from({ length: 5_000 }, (_, i) => ({
      mailId: `message-${i}`, mailboxId: mail!.mailboxId, day: 20_810, status: 'sent',
    }))
    files.set(path, JSON.stringify({ version: 1, handovers, edits: [] }))
    const next = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(unwrap(await next.service.getState()).reports).toHaveLength(1)
    expect(JSON.parse(files.get(path)!).handovers).toEqual(handovers)
  })

  it('keeps the last real schedule slot across a run in the wrong year and a restart', async () => {
    const bench = await eveningInbox()
    await bench.accept()
    const right = bench.clock
    bench.clock = new Date(2020, 0, 1, 7, 59)
    bench.service.wake()
    await bench.advance(2 * 60_000)
    await bench.service.dispose()
    const before = bench.servers.qq.hosts.length
    const next = await createMailBench({ disk: bench.disk, servers: bench.servers, now: right })
    await next.advance(60_000)
    expect(next.servers.qq.hosts).toHaveLength(before)
  })

  it('does not reanalyse after a forward clock jump and correction with the old report gone', async () => {
    const bench = await eveningInbox()
    await bench.accept()
    const right = bench.clock
    bench.clock = new Date(2030, 0, 1)
    bench.service.wake()
    await bench.settle()
    await bench.service.dispose()
    for (const name of bench.disk.files.keys()) if (name.includes('/reports/')) bench.disk.files.delete(name)
    const next = await createMailBench({ disk: bench.disk, servers: bench.servers, now: right })
    await next.runNow()
    expect(next.model.calls).toHaveLength(0)
  })

  it('does not erase a recent report and its edits on a single large clock jump', async () => {
    const bench = await eveningInbox()
    const { reportId, items: [mail] } = await bench.accept()
    const ref = { reportId, mailId: mail!.mailId }
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'done', done: true } }))
    const right = bench.clock
    bench.clock = new Date(2030, 0, 1)
    bench.service.wake()
    await bench.advance(60_000)
    bench.clock = right
    bench.service.wake()
    await bench.settle()
    expect(unwrap(await bench.service.getReport({ reportId })).items).toMatchObject([{ done: true }])
    expect([...bench.disk.files].find(([name]) => name.endsWith('/history'))?.[1]).toContain('"done":true')
  })

  it('remembers a batch actually submitted in the wrong year when the clock catches up', async () => {
    const bench = await eveningInbox()
    const right = bench.clock
    bench.clock = new Date(2020, 0, 1, 10)
    bench.servers.qq.options.mails = [mailFrom(1, new Date(2020, 0, 1, 9))]
    await bench.accept()
    expect(bench.model.calls).toHaveLength(1)
    bench.servers.qq.options.mails = [mailFrom(1, new Date(right.getTime() - HOUR))]
    bench.clock = right
    bench.service.wake()
    await bench.advance(60_000)
    expect(bench.model.calls).toHaveLength(1)
  })

  it('does not submit years of future mail during a clock reset', async () => {
    const bench = await eveningInbox()
    const right = bench.clock
    bench.clock = new Date(2020, 0, 1, 10)
    const report = await bench.accept()
    expect(report.receivedCount).toBe(0)
    expect(bench.model.calls).toHaveLength(0)
    bench.clock = right
    await bench.runNow()
    expect(bench.model.calls).toHaveLength(1)
  })

  it('never resubmits on schedule after a manual reconnect batch was rejected', async () => {
    const bench = await eveningInbox()
    const { items: [mail] } = await bench.accept()
    unwrap(await bench.service.disconnectMailbox({ mailboxId: mail!.mailboxId }))
    await bench.connect()
    bench.model.answer = () => ({ kind: 'rejected', reason: 'other' })
    expect((await bench.accept()).status).toBe('model-busy')
    expect(bench.model.calls).toHaveLength(2)
    bench.model.answer = answerNormally
    await bench.advance(11 * HOUR)
    expect(bench.model.calls).toHaveLength(2)
    expect(await bench.latest()).toMatchObject({ status: 'result-unknown', rerun: { mayHaveCharged: true } })
  })

  it('keeps the original report and charge protection if disconnect cannot save the profile', async () => {
    const bench = await eveningInbox()
    const { reportId, items: [mail] } = await bench.accept()
    const files = bench.disk.files
    const save = files.set.bind(files)
    files.set = (name, value) => {
      if (name.endsWith('/profile')) throw new MailStoreError('邮件汇报保存失败')
      return save(name, value)
    }
    expect((await bench.service.disconnectMailbox({ mailboxId: mail!.mailboxId })).ok).toBe(false)
    files.set = save
    expect.soft((await bench.service.getReport({ reportId })).ok).toBe(true)
    await bench.service.dispose()
    const next = await createMailBench({ disk: bench.disk, servers: bench.servers, now: bench.clock })
    expect(unwrap(await next.service.getState()).mailboxes).toHaveLength(1)
    await next.runNow()
    expect(next.model.calls).toHaveLength(0)
  })

  it('hides disconnected mail even if cleanup fails after saving the profile', async () => {
    const bench = await eveningInbox()
    const { reportId, items: [mail] } = await bench.accept()
    const { files } = bench.disk
    const remove = files.delete.bind(files)
    files.delete = (name) => {
      if (name.includes('/reports/')) throw new MailStoreError('邮件汇报删除失败')
      return remove(name)
    }
    expect((await bench.service.disconnectMailbox({ mailboxId: mail!.mailboxId })).ok).toBe(false)
    files.delete = remove
    expect(unwrap(await bench.service.getState())).toMatchObject({ mailboxes: [], reports: [], enabled: false })
    expect((await bench.service.getReport({ reportId })).ok).toBe(false)
    await bench.service.dispose()
    const next = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(unwrap(await next.service.getState())).toMatchObject({ mailboxes: [], reports: [] })
    expect([...files.keys()].some((name) => name.includes('/reports/'))).toBe(false)
  })

  it('requires a manual decision when the next run after reconnecting is automatic', async () => {
    const bench = await eveningInbox()
    await bench.connect('netease')
    const { items: [mail] } = await bench.accept()
    unwrap(await bench.service.disconnectMailbox({ mailboxId: mail!.mailboxId }))
    await bench.connect()
    await bench.advance(11 * HOUR)
    expect(bench.model.calls).toHaveLength(1)
    expect(await bench.latest()).toMatchObject({ status: 'result-unknown', rerun: { mayHaveCharged: true } })
  })

  it('does not resurrect draft data if an older version disconnected the mailbox', async () => {
    const bench = await eveningInbox()
    const { reportId, items: [mail] } = await bench.accept()
    unwrap(await bench.service.draftReply({ reportId, mailId: mail!.mailId, source: { instruction: '可以安排' } }))
    await bench.service.dispose()
    for (const [path, raw] of bench.disk.files) {
      if (path.includes('/reports/')) bench.disk.files.delete(path)
      if (path.endsWith('/profile')) bench.disk.files.set(path, JSON.stringify({ ...JSON.parse(raw), mailboxes: [], enabled: false }))
    }
    const reopened = await createMailBench({ now: bench.clock, disk: bench.disk })
    expect(unwrap(await reopened.service.getState()).mailboxes).toEqual([])
    expect([...bench.disk.files.values()].join('')).not.toContain('可以安排')
  })

  it('uses a paid draft saved in the report when the history write failed after the answer', async () => {
    const bench = await eveningInbox()
    const { reportId, items: [mail] } = await bench.accept()
    const input = { reportId, mailId: mail!.mailId, source: { instruction: '谢谢' } }
    bench.model.answer = (call) => {
      const files = bench.disk.files
      const save = files.set.bind(files)
      files.set = (name, data) => {
        if (name.endsWith('/history')) throw new MailStoreError('邮件汇报保存失败')
        return save(name, data)
      }
      return answerNormally(call)
    }
    const draft = unwrap(await bench.service.draftReply(input))
    await bench.service.dispose()
    const next = await createMailBench({ disk: { ...bench.disk, files: new Map(bench.disk.files) }, now: bench.clock })
    expect(unwrap(await next.service.draftReply(input))).toEqual(draft)
    expect(next.model.calls).toHaveLength(0)
  })

  it('never restores a pending draft after the mailbox has been disconnected', async () => {
    const bench = await eveningInbox()
    const { reportId, items: [mail] } = await bench.accept()
    const input = { reportId, mailId: mail!.mailId, source: { instruction: '谢谢' } }
    bench.model.answer = () => 'hang'
    const pending = bench.service.draftReply(input)
    await bench.until(() => bench.model.calls.length === 2)
    unwrap(await bench.service.disconnectMailbox({ mailboxId: mail!.mailboxId }))
    expect((await pending).ok).toBe(false)
    expect([...bench.disk.files.values()].join('')).not.toContain('谢谢')
  })

  it.each(['profile', 'final report'])('does not resend on schedule after a single failed %s write without restarting', async (target) => {
    const bench = await eveningInbox()
    await recheckSentMail(bench)
    const { files } = bench.disk
    const save = files.set.bind(files)
    let failed = false
    files.set = (path, content) => {
      if (target === 'profile' ? path.endsWith('/profile') : path.includes('/reports/') && JSON.parse(content).status === 'ready') {
        files.set = save
        failed = true
        throw new MailStoreError('邮件汇报保存失败')
      }
      return save(path, content)
    }
    unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
    await bench.settle()
    expect(failed).toBe(true)
    await expectNoResendTomorrow(bench)
  })

  it('does not resend after an empty search and disconnecting another mailbox', async () => {
    const bench = await eveningInbox()
    const mailboxId = await bench.connect('netease')
    await recheckSentMail(bench)
    expect(await bench.runNow()).toMatchObject({ receivedCount: 0, skippedCount: 1 })
    bench.servers.qq.options.answer = (command) => command === 'UID SEARCH' ? '* SEARCH\r\nOK done' : undefined
    expect(await bench.runNow()).toMatchObject({ receivedCount: 0, skippedCount: 0 })
    unwrap(await bench.service.disconnectMailbox({ mailboxId }))
    await expectNoResendTomorrow(bench)
  })

  it('keeps the customer marks and draft on a long mail left out of the first batch across a restart', async () => {
    const bench = await eveningInbox(12, longText)
    const { reportId, items } = await bench.accept()
    const last = items.at(-1)!
    expect(last).toMatchObject({ subject: '茶杯 1', summary: null, truncated: true })
    expect(bench.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))).not.toContain(last.subject)
    const ref = { reportId, mailId: last.mailId }
    const source = { instruction: '请告诉对方可以安排' }
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'important-sender', important: true } }))
    const draft = unwrap(await bench.service.draftReply({ ...ref, source }))
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'done', done: true } }))
    await setKeywords(bench, '无关词')
    hideFirstBody(bench)
    expect(await bench.runNow()).toMatchObject({ skippedCount: 1 })
    await setKeywords(bench)
    delete bench.servers.qq.options.answer
    await bench.service.dispose()

    const reopened = await createMailBench({ disk: bench.disk, servers: bench.servers, now: bench.clock })
    const report = await reopened.runNow()
    expect.soft(report.items.find(({ mailId }) => mailId === ref.mailId)).toMatchObject({ importantSender: true, done: true })
    expect.soft(unwrap(await reopened.service.draftReply({ reportId: report.reportId, mailId: ref.mailId, source }))).toEqual(draft)
    expect(reopened.model.calls.filter(({ kind }) => kind === 'draft')).toHaveLength(0)
  })

  it('keeps the marks but not a draft for different text when a different body part is recovered', async () => {
    const bench = await eveningInbox()
    const { reportId, items: [mail] } = await bench.accept()
    const ref = { reportId, mailId: mail!.mailId }
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'done', done: true } }))
    const source = { instruction: '可以安排' }
    unwrap(await bench.service.draftReply({ ...ref, source }))
    await setKeywords(bench, '茶杯')
    await bench.runNow()
    await setKeywords(bench)
    const [first] = bench.servers.qq.options.mails
    bench.servers.qq.options.mails = [{ ...first!, text: '请确认另一个日期。' }]
    const recovered = await bench.runNow()
    expect(recovered.items).toMatchObject([{ mailId: mail!.mailId, done: true }])
    expect(bench.model.calls.filter(({ kind }) => kind === 'digest')).toHaveLength(1)
    unwrap(await bench.service.draftReply({ ...ref, reportId: recovered.reportId, source }))
    expect(bench.model.calls.filter(({ kind }) => kind === 'draft')).toHaveLength(2)
  })

  it('shows the conclusion after a successful retry of the previous report when the missing body returns today', async () => {
    const bench = await eveningInbox(1, longText)
    bench.model.answer = () => ({ kind: 'rejected', reason: 'other' })
    const yesterday = await bench.accept()
    expect(yesterday.status).toBe('model-busy')
    await bench.advance(3 * HOUR)
    await setKeywords(bench, '无关词')
    hideFirstBody(bench)
    expect(await bench.runNow()).toMatchObject({ date: '2026-12-24', receivedCount: 0, skippedCount: 1 })
    await setKeywords(bench)
    bench.model.answer = answerNormally
    const { reportId } = yesterday
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
    await bench.settle()
    const result = { status: 'ready', rerun: { kind: 'none' }, items: [{ summary: '处理 茶杯 1', needsLook: false }] }
    expect(unwrap(await bench.service.getReport({ reportId }))).toMatchObject(result)
    delete bench.servers.qq.options.answer
    expect(await bench.runNow()).toMatchObject({ ...result, date: '2026-12-24', skippedCount: 0 })
    expect(bench.model.calls).toHaveLength(2)
  })
})
