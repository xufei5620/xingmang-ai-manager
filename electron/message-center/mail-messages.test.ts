import { describe, expect, it, vi } from 'vitest'
import { buildMailMessages } from '../mail/mail-notices'
import { addressOf, answerNormally, createMailBench, credential, digestAnswer, leaseA, leaseB, mailFrom, unwrap, type MailBench } from '../mail/mail-service.test-support'
import { createFakeMailbox } from '../mail/mailbox-server.test-support'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createMessageCenter } from './center'
import { buildArrivalNotices } from './desktop-notices'
import type { MessageRecord } from './read-store'
import { unwrapMessages } from './source-messages'

const hour = 3_600_000
const day = 24 * hour

/** 真的邮件服务接真的消息中心，只有邮箱、模型和硬盘是假的。 */
async function createFixture(options: { readonly mails?: number } = {}) {
  const start = new Date(2026, 11, 23, 9, 0)
  const mails = Array.from({ length: options.mails ?? 2 }, (_, index) => mailFrom(index + 1, new Date(start.getTime() - (index + 1) * hour)))
  const bench = await createMailBench({ now: start, servers: { qq: createFakeMailbox({ credential, mails }) } })
  const saved = new Map<number, MessageRecord>()
  let lease: UiAccountLease = leaseA
  const onError = vi.fn()
  const onArrived = vi.fn()
  const center = createMessageCenter({
    store: { read: async ({ userId }) => saved.get(userId) ?? { read: [], firstSeen: {} }, write: async ({ userId }, record) => { saved.set(userId, record) } },
    captureAccount() {
      const captured = lease
      return { lease: captured, isCurrent: () => lease === captured }
    },
    sources: () => new Map([['mail', {
      read: async () => buildMailMessages(await bench.service.readNotices()),
      subscribe: () => () => undefined,
    }]]),
    onError, onArrived,
  })
  return {
    bench, onError, onArrived, center,
    async messages() {
      center.follow()
      await new Promise((resolve) => { setTimeout(resolve, 5) })
      const { items, unreadCount } = unwrapMessages(await center.service.getSnapshot())
      expect(new Set(items.map(({ id }) => id)).size).toBe(items.length)
      for (const item of items) {
        expect(item).toMatchObject({ title: '邮件汇报', target: { kind: 'page', page: 'mail' } })
        for (const secret of ['陈越', 'chen@example.test', '茶杯', '报价', addressOf.qq, credential]) expect(JSON.stringify(item)).not.toContain(secret)
      }
      return { unreadCount, items: items.map(({ category, detail }) => [category, detail]) }
    },
    async switchTo(next: UiAccountLease) {
      const switching = bench.service.switchAccount(next)
      lease = next
      center.reset()
      await switching
      await bench.settle()
    },
  }
}

async function reconnect({ service, settle }: MailBench, mailboxId: string): Promise<void> {
  unwrap(await service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential, mailboxId }))
  await settle()
}

async function catchUpWhileWaitingForBalance(bench: MailBench) {
  const mailboxId = await bench.connect()
  await bench.connect('netease')
  bench.servers.netease.options.greeting = '* BYE'
  bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
  const { reportId } = await bench.accept()
  bench.servers.netease.options.mails.push(mailFrom(2, bench.clock))
  bench.servers.netease.options.greeting = '* OK'
  bench.service.wake()
  await bench.settle()
  return { mailboxId, reportId }
}

describe('messages of the daily mail report', () => {
  it('lists separate deadlines without mail content, a second desktop notice or a second unread badge', async () => {
    const { bench, center, switchTo } = await createFixture()
    await bench.connect()
    bench.model.answer = ({ mails }) => digestAnswer(mails, () => ({ category: 'due', deadline: '周五下班前' }))
    const { reportId, items } = await bench.accept()
    for (const { mailId } of items) unwrap(await bench.service.changeMail({ reportId, mailId, change: { kind: 'reminder', on: true } }))
    await bench.advance(day)
    const due = buildMailMessages(await bench.service.readNotices()).filter(({ title }) => title === '邮件提醒')
    expect(due).toHaveLength(2)
    expect(buildArrivalNotices('mail', due)).toEqual([])
    const reminders = async () => unwrapMessages(await center.service.getSnapshot()).items.filter(({ title }) => title === '邮件提醒')
    const first = await reminders()
    expect(new Set(first.map(({ id }) => id)).size).toBe(2)
    for (const { mailId } of items) {
      expect(first.find(({ id }) => id.startsWith(`mail:reminder:${mailId}:`))?.target).toMatchObject({ reminderId: mailId })
    }
    for (const item of first) {
      expect(item).toMatchObject({ unread: true, target: { kind: 'page', page: 'mail' }, at: bench.clock.toISOString() })
      for (const secret of ['陈越', 'chen@example.test', '茶杯', '报价', addressOf.qq, credential]) expect(JSON.stringify(item)).not.toContain(secret)
    }
    unwrapMessages(await center.service.markRead({ id: first[0]!.id }))
    await switchTo(leaseB)
    expect(await reminders()).toEqual([])
    await switchTo({ ...leaseA, sessionRevision: 3 })
    expect(await reminders()).toEqual([{ ...first[0], unread: false }, first[1]])
    center.dispose()
    await bench.service.dispose()
  })

  it('says nothing to a customer who never connected a mailbox, or only connected one', async () => {
    const { bench, messages, onError } = await createFixture()
    expect(await messages()).toEqual({ unreadCount: 0, items: [] })
    await bench.advance(2 * day)
    expect(await messages()).toEqual({ unreadCount: 0, items: [] })
    await bench.connect()
    expect(await messages()).toEqual({ unreadCount: 0, items: [] })
    expect(onError).not.toHaveBeenCalled()
  })

  it('exposes a structured reply count on the latest digest only', async () => {
    const { bench } = await createFixture()
    await bench.connect()
    await bench.accept()
    expect(buildMailMessages(await bench.service.readNotices())).toMatchObject([{ mailPendingReplyCount: 2 }])
    bench.featureOff = '暂停使用'
    expect(buildMailMessages(await bench.service.readNotices())[0]).not.toHaveProperty('mailPendingReplyCount')
    bench.featureOff = null
    await bench.advance(day)
    const messages = buildMailMessages(await bench.service.readNotices())
    expect(messages[0]).toMatchObject({ category: 'task', mailPendingReplyCount: 0 })
    expect(messages[1]).not.toHaveProperty('mailPendingReplyCount')
  })

  it('keeps a balance warning across an empty day without sending or ringing again', async () => {
    const { bench, center, messages } = await createFixture()
    await bench.connect()
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    const { reportId } = await bench.accept()
    const issue = ['waiting', '余额不足，汇报未完成']
    expect((await messages()).items).toContainEqual(issue)
    await center.service.markAllRead()
    await bench.advance(day)
    expect(await messages()).toEqual({ unreadCount: 1, items: [['task', '汇报已生成'], issue] })
    expect(bench.model.calls).toHaveLength(1)
    bench.model.answer = answerNormally
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: 'after-top-up' }))
    await bench.settle()
    expect((await messages()).items).not.toContainEqual(issue)
  })

  it('keeps a read balance warning silent when another mailbox reconnects without new mail', async () => {
    const { bench, center, messages, onArrived } = await createFixture({ mails: 0 })
    const empty = await bench.connect()
    await bench.connect('netease')
    bench.servers.netease.options.mails.push(mailFrom(1, bench.clock))
    bench.servers.qq.options.credential = 'changed-elsewhere'
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    const { reportId } = await bench.accept()
    const warning = ['waiting', '余额不足，汇报未完成']
    expect((await messages()).items).toContainEqual(warning)
    await center.service.markAllRead()
    onArrived.mockClear()

    await bench.advance(60_000)
    bench.servers.qq.options.credential = credential
    await reconnect(bench, empty)
    expect(await messages()).toEqual({ unreadCount: 0, items: [warning] })
    expect(onArrived).not.toHaveBeenCalled()
    expect(bench.model.calls).toHaveLength(1)

    // 原来的「重新分析」仍可用，再次被拒才是一次新提醒。
    await bench.advance(60_000)
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: 'after-empty-reconnect' }))
    await bench.settle()
    expect(await messages()).toEqual({ unreadCount: 1, items: [warning] })
    expect(onArrived).toHaveBeenCalledTimes(1)
  })

  it('asks to check the original when only unanalysed mail remains after disconnecting and reopening', async () => {
    const { bench, messages } = await createFixture({ mails: 1 })
    const { mailboxId } = await catchUpWhileWaitingForBalance(bench)
    expect((await messages()).items).toEqual([['waiting', '余额不足，汇报未完成']])
    unwrap(await bench.service.disconnectMailbox({ mailboxId }))
    expect(bench.model.calls).toHaveLength(1)
    await bench.service.dispose()

    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
    expect(await reopened.latest()).toMatchObject({ status: 'ready', items: [{ needsLook: true, summary: null }] })
    expect(buildMailMessages(await reopened.service.readNotices())).toMatchObject([
      { category: 'task', detail: '汇报已生成，1 封请查看原文', mailPendingReplyCount: 0 },
    ])
    expect(reopened.model.calls).toHaveLength(0)
  })

  it('counts mail to check separately from replies until it is handled', async () => {
    const { bench, messages } = await createFixture({ mails: 1 })
    const { reportId } = await catchUpWhileWaitingForBalance(bench)
    bench.model.answer = answerNormally
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: 'retry-original-batch' }))
    await bench.settle()
    expect((await messages()).items).toEqual([['task', '汇报已生成，1 封待回复，1 封请查看原文']])
    const { mailId } = (await bench.latest()).items.find(({ needsLook }) => needsLook)!
    unwrap(await bench.service.changeMail({ reportId, mailId, change: { kind: 'done', done: true } }))
    expect((await messages()).items).toEqual([['task', '汇报已生成，1 封待回复']])
  })

  it('keeps one message a day, and a second look at the same day is not new', async () => {
    const { bench, center, messages } = await createFixture()
    await bench.connect()
    await bench.accept()
    expect(await messages()).toEqual({ unreadCount: 1, items: [['task', '汇报已生成，2 封待回复']] })
    await center.service.markAllRead()
    bench.servers.qq.options.mails.push(mailFrom(9, bench.clock))
    await bench.advance(hour)
    await bench.runNow()
    expect(await messages()).toEqual({ unreadCount: 0, items: [['task', '汇报已生成，3 封待回复']] })
    await bench.advance(day)
    expect((await messages()).unreadCount).toBe(1)
    expect((await messages()).items).toHaveLength(2)
  })

  it('asks for a new code once, forgets it when connected again, and rings for the next refusal', async () => {
    const { bench, center, messages } = await createFixture()
    const mailboxId = await bench.connect()
    await bench.accept()
    await center.service.markAllRead()
    const expired = ['waiting', 'QQ 邮箱的授权码已失效，请重新连接']
    for (let round = 0; round < 2; round += 1) {
      bench.servers.qq.options.credential = 'changed-elsewhere'
      await bench.advance(hour)
      await bench.runNow()
      expect((await messages()), String(round)).toMatchObject({ unreadCount: 1, items: expect.arrayContaining([expired]) })
      await center.service.markAllRead()
      // 没处理的，过一会儿再试也不重新催。
      await bench.advance(hour)
      await bench.runNow()
      expect((await messages()).unreadCount).toBe(0)
      bench.servers.qq.options.credential = credential
      await reconnect(bench, mailboxId)
      expect((await messages()).items).not.toContainEqual(expired)
    }
  })

  it('takes back a failed connection by itself when the next try gets through', async () => {
    const { bench, messages } = await createFixture()
    await bench.connect()
    bench.servers.qq.options.answer = () => 'close'
    await bench.accept()
    expect((await messages()).items).toEqual([['waiting', 'QQ 邮箱连接失败，请检查网络']])
    bench.servers.qq.options.answer = undefined
    await bench.runNow()
    expect((await messages()).items).toEqual([['task', '汇报已生成，2 封待回复']])
  })

  it('waits for the customer when the money ran out, and rings again when it runs out again', async () => {
    const { bench, center, messages } = await createFixture()
    await bench.connect()
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    const { reportId } = await bench.accept()
    for (let round = 0; round < 2; round += 1) {
      expect(await messages()).toEqual({ unreadCount: 1, items: [['waiting', '余额不足，汇报未完成']] })
      await center.service.markAllRead()
      await bench.advance(60_000)
      unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: `again-${round}` }))
      await bench.settle()
    }
  })

  it('does not bring back an older unfinished report while a newer one is being sorted out', async () => {
    const { bench, messages } = await createFixture()
    await bench.connect()
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    await bench.accept()
    await bench.advance(day)
    bench.servers.qq.options.mails.push(mailFrom(9, bench.clock))
    const { reportId } = await bench.runNow()
    expect((await messages()).items).toEqual([['waiting', '余额不足，汇报未完成']])
    bench.model.answer = () => 'hang'
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: 'rerun-while-older' }))
    expect(unwrap(await bench.service.getState())).toMatchObject({ runningReportId: reportId, reports: [{ status: 'running' }, { status: 'insufficient-balance' }] })
    expect((await messages()).items).toEqual([])
    await bench.service.dispose()
  })

  it('asks for nothing while the feature is switched off, and asks again once it is back', async () => {
    const { bench, messages } = await createFixture()
    await bench.connect()
    await bench.accept()
    bench.servers.qq.options.credential = 'changed-elsewhere'
    await bench.runNow()
    const report = ['task', '汇报已生成，2 封待回复']
    expect((await messages()).items).toHaveLength(2)
    for (const [off, count] of [['暂停使用', 1], [null, 2]] as const) {
      bench.featureOff = off
      bench.events.length = 0
      // 没人点，只等它自己发现开关变了。
      await bench.advance(6 * 60_000)
      expect(bench.events.filter(({ type }) => type === 'state')).toHaveLength(1)
      const { items } = await messages()
      expect(items).toHaveLength(count)
      expect(items).toContainEqual(report)
    }
  })

  it('shows another account nothing of it and keeps what was read', async () => {
    const { bench, center, messages, switchTo } = await createFixture()
    await bench.connect()
    await bench.accept()
    await center.service.markAllRead()
    await switchTo(leaseB)
    expect(await messages()).toEqual({ unreadCount: 0, items: [] })
    await switchTo({ ...leaseA, sessionRevision: 3 })
    expect(await messages()).toEqual({ unreadCount: 0, items: [['task', '汇报已生成，2 封待回复']] })
  })

  it('asks to connect again when the settings cannot be read', () => {
    expect(buildMailMessages({ isOff: false, settingsLost: true, failing: [], reports: [] })).toMatchObject([{ category: 'waiting', detail: '邮箱设置无法读取，请重新连接邮箱', at: null }])
  })
})
