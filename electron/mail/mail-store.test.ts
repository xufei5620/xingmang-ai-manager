import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SafeStorageLike } from '../account-session-store'
import { defaultMailProfile, parseMailHistory, parseMailProfile, parseMailReminders, parseMailReport, type StoredMail, type StoredProfile, type StoredReport } from './mail-records'
import { createMailBench, credential, mailFrom, nextRequestId, unwrap, type MailBench } from './mail-service.test-support'
import { createMailStore, MailStoreError } from './mail-store'

/** 换一把钥匙就解不开，明文也不会出现在文件里。 */
function fakeStorage(key = 7, available = true): SafeStorageLike {
  const turn = (bytes: Buffer) => Buffer.from(bytes.map((byte) => byte ^ key))
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => turn(Buffer.from(`ok${text}`)),
    decryptString(bytes) {
      const text = turn(bytes).toString()
      if (!text.startsWith('ok')) throw new Error('cannot decrypt')
      return text.slice(2)
    },
  }
}

const owner = { realmId: 'xm-account', userId: '42' } as const
const mail: StoredMail = {
  mailId: 'a'.repeat(32), mailboxId: 'mailbox-1', providerId: 'qq', senderName: '陈越', senderAddress: 'chen@example.test', receivedAt: '2026-12-26T03:00:00.000Z', subject: '茶杯报价', text: '请在周五前报价', truncated: false, linkCount: 0,
  matched: ['bank'], checkedKeywords: ['离婚'], foreignLanguage: null, impersonation: null, state: 'done',
  conclusion: { bucket: 'reply', summary: '需报价', quote: '请在周五前报价', deadline: { text: '周五前', date: '2027-01-01' }, replies: [{ optionId: 'r1', label: '报价' }], scam: null },
  done: false, bucketOverride: null, important: false,
  drafts: [{ key: 'option:r1', source: { optionId: 'r1' }, parts: [{ kind: 'text', text: '您好' }, { kind: 'blank', blankId: 'b1', blank: 'price', label: '价格' }], chineseMeaning: null }],
  translation: { subject: '标题', paragraphs: [{ text: '段', translated: true }], numbersMismatch: false }, pendingRequests: ['translate'],
}
const report: StoredReport = { reportId: 'report-0001', date: '2026-12-26', createdAt: '2026-12-26T08:00:00.000Z', status: 'ready', mails: [mail], filtered: [{ mailId: 'b'.repeat(32), mailboxId: 'mailbox-1', reason: 'verification' }, { mailId: 'c'.repeat(32), mailboxId: 'mailbox-1', reason: 'custom', customRules: 'd'.repeat(32) }], skipped: { 'mailbox-1': 3 }, failedMailboxIds: [], lateGeneratedAt: null, aiFamily: 'deepseek' }
const profile: StoredProfile = {
  ...defaultMailProfile, enabled: true, after: '2026-12-26 08:00', before: '2026-12-27 08:00', blockedSenders: [{ address: 'x@a.test', name: 'X' }], consent: { acceptedAt: '2026-12-26T08:00:00.000Z', aiFamily: 'gpt' },
  mailboxes: [{ mailboxId: 'mailbox-1', providerId: 'qq', address: 'lin@qq.com', credential: 'secretcode', health: 'ok', receivedUntil: '2026-12-26T08:00:00.000Z', senders: [{ address: 'chen@example.test', name: '陈越', days: [[20_813, 2], [20_812, 1]] }] }],
}
const reminder = { mailId: mail.mailId, mailboxId: 'mailbox-1', dueDate: '2027-01-01', summary: '需报价' }

let directory = ''
let current = true

function open(options: Partial<Parameters<typeof createMailStore>[0]> = {}) {
  return createMailStore({ userDataDirectory: directory, storage: fakeStorage(), owner, isCurrent: () => current, ...options })
}

async function listFiles(): Promise<string[]> {
  return (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name))
}

/** 临时目录里的加密文件真写盘，等本轮最终汇报，不能用假时钟猜磁盘什么时候写完。 */
function nextFinishedReport({ service }: MailBench): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = service.subscribe((event) => {
      if (event.type !== 'report' || event.report.status === 'running' || service.countRunning() !== 0) return
      unsubscribe()
      resolve()
    })
  })
}

beforeEach(async () => {
  current = true
  directory = await mkdtemp(path.join(os.tmpdir(), 'xingmang-mail-store-'))
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

describe('mail store', () => {
  it('stores an early expiry only for the rejected account without loading its reports', async () => {
    const owed = new Date(2026, 11, 27, 8).toISOString()
    await open().saveProfile({ ...profile, owed })
    const other = { realmId: 'api-account', userId: owner.userId } as const
    await open({ owner: other }).saveProfile({ ...profile, owed })
    const bench = await createMailBench({ createStore: (target, isCurrent) => open({ owner: target, isCurrent }) })
    await bench.service.switchAccount(null)
    void bench.service.pause('expired', owner)
    await bench.service.dispose()
    expect((await open().load()).profile).toEqual({ ...profile, skipCatchUp: true })
    expect((await open({ owner: other }).load()).profile).toEqual({ ...profile, owed })
    expect(bench.errors).toEqual([])
  })

  it('does not rewrite a newer profile when startup login has expired', async () => {
    await open().saveProfile(profile)
    const [file] = await listFiles()
    const original = fakeStorage().encryptString(JSON.stringify({ version: 1, ...owner, content: { ...profile, version: 2 } })).toString('base64')
    await writeFile(file!, original)
    const bench = await createMailBench({ createStore: (target, isCurrent) => open({ owner: target, isCurrent }) })
    await bench.service.pause('expired', owner)
    expect(await readFile(file!, 'utf8')).toEqual(original)
    expect(bench.errors).toHaveLength(1)
    expect(unwrap(await bench.service.getState()).mailboxes).toEqual([])
    await bench.service.dispose()
  })

  it('keeps a charged recheck visible to a reader that only knows filtered mail, without counting it twice', async () => {
    const recheck = { mailId: 'e'.repeat(32), mailboxId: mail.mailboxId, wasSent: true }
    const retrying = { ...report, rechecks: [recheck] }
    await open().saveReport(retrying)
    const [file] = await listFiles()
    const plain = fakeStorage().decryptString(Buffer.from(await readFile(file!, 'utf8'), 'base64'))
    const old = JSON.parse(plain)
    expect(old.content.filtered).toContainEqual(expect.objectContaining(recheck))
    expect((await open().load()).reports).toEqual([retrying])
    // 旧版写回时不认识 rechecks，只保留原有的 filtered 字段。
    delete old.content.rechecks
    await writeFile(file!, fakeStorage().encryptString(JSON.stringify(old)).toString('base64'))
    expect((await open().load()).reports).toEqual([retrying])
  })

  it('rejects unreadable handover data without replacing it or hiding readable reports', async () => {
    await open().saveProfile(profile)
    await open().saveReport(report)
    const directory = path.dirname((await listFiles()).find((file) => file.endsWith('profile.dat'))!)
    const history = path.join(directory, 'history.dat')
    const future = fakeStorage().encryptString(JSON.stringify({ version: 1, ...owner, content: { version: 2 } })).toString('base64')
    for (const [content, historyIssue] of [['broken', 'unreadable'], [future, 'newer']] as const) {
      await writeFile(history, content)
      const loaded = await open().load()
      expect(loaded).toMatchObject({ profile, reports: [report], historyIssue })
      expect(loaded.history).toBeUndefined()
      expect(await readFile(history, 'utf8')).toBe(content)
    }
  })

  it('allows reconnecting and removing a mailbox after both encrypted files become unreadable', async () => {
    await open().saveProfile(profile)
    await open().saveHistory({ version: 1, handovers: [], edits: [] })
    const file = (await listFiles()).find((name) => name.endsWith('history.dat'))!
    const original = await readFile(file)
    const storage = fakeStorage(9)
    const bench = await createMailBench({ createStore: (_, isCurrent) => open({ storage, isCurrent }) })
    expect(unwrap(await bench.service.getState())).toMatchObject({ settingsLost: true, mailboxes: [] })
    const mailboxId = await bench.connect()
    expect(unwrap(await bench.service.disconnectMailbox({ mailboxId })).mailboxes).toEqual([])
    await bench.service.dispose()
    expect((await open({ storage }).load()).profile?.mailboxes).toEqual([])
    expect(await readFile(file)).toEqual(original)
  })

  it.each(['broken', 'newer'])('skips the due slot and owed retries but allows manual runs with %s history', async (kind) => {
    const now = new Date(2026, 11, 26, 9)
    const owed = new Date(now.getTime() - 3_600_000).toISOString()
    const mailboxes = profile.mailboxes.map((mailbox) => ({ ...mailbox, credential }))
    await open().saveProfile({ ...profile, mailboxes, after: '2026-12-25 08:00', before: undefined, owed, dailyTime: '08:00' })
    const file = path.join(path.dirname((await listFiles())[0]!), 'history.dat')
    const original = kind === 'broken' ? 'broken' : fakeStorage().encryptString(JSON.stringify({ version: 2, ...owner })).toString('base64')
    await writeFile(file, original)
    const createStore = () => open()
    const bench = await createMailBench({ now, createStore })
    const state = unwrap(await bench.service.getState())
    expect(state.historyNotice).toContain(kind === 'broken' ? '无法读取' : '新版')
    expect(state.historyNotice).toContain('重复扣费')
    expect(state.nextRunAt).toBe(new Date(2026, 11, 27, 8).toISOString())
    bench.servers.qq.options.mails = [mailFrom(1, new Date(now.getTime() - 10_000))]
    bench.service.wake()
    await bench.advance(31 * 60_000)
    expect(bench.model.calls).toHaveLength(0)
    expect(bench.servers.qq.hosts).toHaveLength(0)
    const manual = nextFinishedReport(bench)
    unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
    await manual
    expect(bench.service.countRunning()).toBe(0)
    expect(bench.model.calls).toHaveLength(1)
    await bench.service.dispose()
    expect(await readFile(file, 'utf8')).toBe(original)
    const restored = await open().load()
    expect(restored.history?.handovers).toHaveLength(1)
    for (const item of restored.reports) await open().removeReport(item.reportId)
    const next = await createMailBench({ now: new Date(2026, 11, 27, 8), createStore, servers: bench.servers })
    expect(unwrap(await next.service.getState()).historyNotice).toBeUndefined()
    next.servers.qq.options.mails.push(mailFrom(2, new Date(2026, 11, 27, 7)))
    const scheduled = nextFinishedReport(next)
    next.service.wake()
    await scheduled
    expect(next.service.countRunning()).toBe(0)
    expect(next.model.calls).toHaveLength(1)
    expect(next.model.calls[0]!.mails.map(({ subject }) => subject)).toEqual(['茶杯 2'])
    await next.service.dispose()
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  it.each([true, false])('holds uncertain mail for explicit reanalysis after midnight, restart: %s', async (restart) => {
    const now = new Date(2026, 11, 26, 22, 15)
    const createStore = () => open()
    const mailboxes = profile.mailboxes.map((mailbox) => ({ ...mailbox, credential, receivedUntil: new Date(2026, 11, 26, 22).toISOString() }))
    await open().saveProfile({ ...profile, mailboxes, before: undefined, after: '2026-12-26 22:00' })
    const file = path.join(path.dirname((await listFiles())[0]!), 'history.dat')
    await writeFile(file, 'broken')
    let bench = await createMailBench({ now, createStore })
    expect(unwrap(await bench.service.getState()).historyNotice).toContain('重复扣费')
    bench.clock = new Date(2026, 11, 27, 0, 1)
    if (restart) {
      await bench.service.dispose()
      bench = await createMailBench({ now: bench.clock, createStore })
    }
    bench.servers.qq.options.mails = [mailFrom(1, new Date(2026, 11, 26, 21, 59)), mailFrom(2, new Date(2026, 11, 26, 23))]
    const ready = nextFinishedReport(bench)
    unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
    await ready
    const latest = await bench.latest()
    expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 2']])
    expect(latest).toMatchObject({ status: 'result-unknown', rerun: { mayHaveCharged: true } })
    const confirmed = nextFinishedReport(bench)
    unwrap(await bench.service.rerun({ reportId: latest.reportId, aiFamily: latest.aiFamily!, clientRequestId: nextRequestId() }))
    await confirmed
    expect(bench.model.calls[1]?.mails.map(({ subject }) => subject)).toEqual(['茶杯 1'])
    await bench.service.dispose()
    expect(await readFile(file, 'utf8')).toBe('broken')
  })

  it.each([true, false])('keeps the last known collection time when rebuilding on a slow clock, restart: %s', async (restart) => {
    const now = new Date(2026, 11, 26, 21, 45)
    const createStore = () => open()
    const mailboxes = profile.mailboxes.map((mailbox) => ({ ...mailbox, credential, receivedUntil: new Date(2026, 11, 26, 22).toISOString() }))
    await open().saveProfile({ ...profile, mailboxes, before: undefined, after: '2026-12-26 08:00' })
    const file = path.join(path.dirname((await listFiles())[0]!), 'history.dat')
    const original = fakeStorage().encryptString(JSON.stringify({ version: 2, ...owner })).toString('base64')
    await writeFile(file, original)
    let bench = await createMailBench({ now, createStore })
    expect(unwrap(await bench.service.getState()).historyNotice).toContain('新版')
    bench.clock = new Date(2026, 11, 26, 22, 1)
    bench.service.wake()
    if (restart) {
      await bench.service.dispose()
      bench = await createMailBench({ now: bench.clock, createStore })
      unwrap(await bench.service.getState())
    }
    bench.servers.qq.options.mails = [mailFrom(1, new Date(2026, 11, 26, 21, 59)), mailFrom(2, new Date(2026, 11, 27, 7, 59))]
    const scheduled = nextFinishedReport(bench)
    bench.clock = new Date(2026, 11, 27, 8)
    bench.service.wake()
    await bench.advance(60_000)
    await scheduled
    expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 2']])
    expect(await bench.latest()).toMatchObject({ receivedCount: 2, rerun: { mayHaveCharged: true } })
    await bench.service.dispose()
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  it('keeps each confirmed reminder date across a restart alongside legacy reminders', async () => {
    const dated = { ...reminder, mailId: 'dated-mail', checkedOn: '2026-12-27' }
    await open().saveReminders([reminder, dated])
    expect((await open().load()).reminders).toEqual([reminder, dated])
  })

  it('separates encrypted delivered reminders from the schedule and checks their owner and time', async () => {
    const delivered = { ...reminder, at: '2026-12-31T01:00:00.000Z' }
    await open().saveReminderInbox([delivered])
    await open().saveReminders([reminder])
    await open().saveReminders([])
    expect(await open().load()).toMatchObject({ reminders: [], delivered: [delivered] })
    const [file] = await listFiles()
    const saved = await readFile(file!, 'utf8')
    for (const field of [reminder.summary, reminder.mailId, delivered.at]) expect(saved).not.toContain(field)
    await expect(open().saveReminderInbox([{ ...delivered, at: 'invalid' }])).rejects.toThrow(MailStoreError)
    expect(await readFile(file!, 'utf8')).toBe(saved)
    expect((await open({ owner: { ...owner, userId: '84' } }).load()).delivered).toBeUndefined()
    await open().saveReminderInbox([])
    expect(await listFiles()).toEqual([])
    await open({ storage: fakeStorage(7, false) }).saveReminderInbox([delivered])
    expect(await listFiles()).toEqual([])
  })

  it('reserves the last inbox slot only once and explains the limit before accepting a new reminder', async () => {
    const store = open()
    await store.saveProfile({ ...profile, enabled: false })
    const other = { ...mail, mailId: 'other-mail' }
    await store.saveReport({ ...report, mails: [mail, other] })
    await store.saveReminderInbox(Array.from({ length: 999 }, (_, i) => ({
      ...reminder, mailId: `unread-mail-${i}`, dueDate: '2026-12-27', at: '2026-12-26T01:00:00.000Z',
    })))
    const { service } = await createMailBench({ createStore: () => open(), now: new Date(2026, 11, 28, 9) })
    const set = (mailId: string) => service.changeMail({ reportId: report.reportId, mailId, change: { kind: 'reminder', on: true } })
    unwrap(await set(mail.mailId))
    unwrap(await set(mail.mailId))
    expect(await set(other.mailId)).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('1000') } })
    expect((await store.load()).reminders.map(({ mailId }) => mailId)).toEqual([mail.mailId])
    unwrap(await service.getState({ seenReminderId: 'unread-mail-0' }))
    unwrap(await set(other.mailId))
    await service.dispose()
    expect((await store.load()).reminders.map(({ mailId }) => mailId)).toEqual([mail.mailId, other.mailId])
  })

  it('delivers what fits and retries the rest after the deadline and a restart without evicting unread mail', async () => {
    const createStore = () => open()
    const store = createStore()
    await store.saveProfile({ ...profile, enabled: false })
    const old = Array.from({ length: 999 }, (_, i) => ({
      ...reminder, mailId: `unread-mail-${i}`, dueDate: '2026-12-29', at: '2026-12-28T01:00:00.000Z',
    }))
    const next = { ...reminder, mailId: 'next-mail' }
    await store.saveReminderInbox(old)
    await store.saveReminders([reminder, next])
    const visit = await createMailBench({ createStore, now: new Date(2026, 11, 31, 9) })
    await visit.until(() => visit.notices.length > 0 || visit.errors.length > 0)
    await visit.service.dispose()
    expect(visit.notices).toEqual([{ reminderId: reminder.mailId, dueDate: reminder.dueDate }])
    expect(visit.errors).toEqual([])
    const full = await store.load()
    expect(full.delivered?.slice(0, 999)).toEqual(old)
    expect(full.delivered).toHaveLength(1_000)
    expect(full.reminders.map(({ mailId }) => mailId)).toEqual([next.mailId])

    const later = await createMailBench({ createStore, now: new Date(2027, 0, 3, 9) })
    await later.advance(5 * 60_000)
    expect(later.notices).toEqual([])
    unwrap(await later.service.getState({ seenReminderId: old[0]!.mailId }))
    await later.advance(5 * 60_000)
    await later.until(() => later.notices.length > 0 || later.errors.length > 0)
    await later.service.dispose()
    expect(later.errors).toEqual([])
    expect(later.notices).toEqual([{ reminderId: next.mailId, dueDate: next.dueDate }])
    const reopened = await createMailBench({ createStore, now: later.clock })
    const state = unwrap(await reopened.service.getState())
    expect(state.reminders.map(({ reminderId }) => reminderId)).toEqual([...old.slice(1), reminder, next].map(({ mailId }) => mailId))
    expect(reopened.notices).toEqual([])
    expect((await store.load()).reminders).toEqual([])
    await reopened.service.dispose()
  })

  it('gives back exactly what was saved', async () => {
    const store = open()
    expect(await store.load()).toEqual({ profile: null, isProfileLost: false, reports: [], reminders: [] })
    await store.saveProfile(profile)
    await store.saveReport(report)
    await store.saveReminders([reminder])
    expect(await open().load()).toEqual({ profile, isProfileLost: false, reports: [report], reminders: [reminder] })
    await store.saveReminders([])
    await store.removeReport(report.reportId)
    expect(await open().load()).toEqual({ profile, isProfileLost: false, reports: [], reminders: [] })
  })

  it('combines both sets of handovers when the original can be read again', async () => {
    const original = { mailId: 'original-id', mailboxId: 'mailbox-1', day: 20_810, status: 'sent' as const }
    const recent = { ...original, mailId: 'recovery-id' }
    await open().saveProfile(profile)
    await open().saveHistory({ version: 1, handovers: [original], edits: [] })
    const file = (await listFiles()).find((name) => name.endsWith('history.dat'))!
    const before = await readFile(file)
    await writeFile(file, 'broken')
    const recovery = open()
    await recovery.load()
    await recovery.saveHistory({ version: 1, handovers: [recent], edits: [], recoveredAt: '2026-12-26T00:00:00.000Z' })
    expect(await readFile(file, 'utf8')).toBe('broken')
    await writeFile(file, before)
    const bench = await createMailBench({ createStore: () => open(), now: new Date(2026, 11, 26, 9) })
    unwrap(await bench.service.getState())
    await bench.service.dispose()
    const loaded = await open().load()
    expect(loaded.history?.handovers).toEqual([original, recent])
    expect(loaded.recoveredHistory).toBeUndefined()
    expect(await listFiles()).toHaveLength(2)
  })

  it('does not bring back marks or drafts from an original restored after disconnect and reconnect', async () => {
    const now = new Date(2026, 11, 26, 9)
    const createStore = () => open()
    const bench = await createMailBench({ now, createStore })
    const mailboxId = await bench.connect()
    bench.servers.qq.options.mails = [mailFrom(1, new Date(now.getTime() - 10_000))]
    const ready = nextFinishedReport(bench)
    unwrap(await bench.service.acceptAndStart({ clientRequestId: nextRequestId(), aiFamily: 'deepseek' }))
    await ready
    const { reportId, items: [item] } = await bench.latest()
    const ref = { reportId, mailId: item!.mailId }
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'done', done: true } }))
    unwrap(await bench.service.draftReply({ ...ref, source: { instruction: '以前的草稿' } }))
    await bench.service.dispose()
    const file = (await listFiles()).find((name) => name.endsWith('history.dat'))!
    const before = await readFile(file)
    await writeFile(file, 'broken')
    const next = await createMailBench({ now, createStore, servers: bench.servers })
    unwrap(await next.service.disconnectMailbox({ mailboxId }))
    await next.connect()
    const collected = nextFinishedReport(next)
    unwrap(await next.service.acceptAndStart({ clientRequestId: nextRequestId(), aiFamily: 'deepseek' }))
    await collected
    expect((await next.latest()).items).toMatchObject([{ mailId: ref.mailId, done: false }])
    await next.service.dispose()
    expect(await readFile(file, 'utf8')).toBe('broken')
    await writeFile(file, before)
    const restored = await createMailBench({ now, createStore, servers: bench.servers })
    expect((await restored.latest()).items).toMatchObject([{ mailId: ref.mailId, done: false }])
    await restored.service.dispose()
    const history = (await open().load()).history!
    expect(history.handovers).toMatchObject([{ mailId: ref.mailId, status: 'sent' }])
    expect(JSON.stringify(history.edits)).not.toContain('以前的草稿')
  })

  it('never overwrites either unreadable copy after a second loss of local storage access', async () => {
    await open().saveProfile(profile)
    const folder = path.dirname((await listFiles())[0]!)
    const files = ['history.dat', 'history-recovery.dat'].map((name) => path.join(folder, name))
    for (const file of files) await writeFile(file, 'unreadable')
    const bench = await createMailBench({ createStore: () => open() })
    expect(unwrap(await bench.service.getState()).historyNotice).toContain('无法读取')
    await bench.service.dispose()
    for (const file of files) expect(await readFile(file, 'utf8')).toBe('unreadable')
  })

  it('leaves nothing readable on the disk', async () => {
    const store = open()
    await store.saveProfile(profile)
    await store.saveReport(report)
    await store.saveReminders([reminder])
    const files = await listFiles()
    expect(files).toHaveLength(3)
    for (const file of files) {
      const content = await readFile(file, 'utf8')
      for (const secret of ['secretcode', 'lin@qq.com', 'chen@example.test', '陈越', '茶杯', '需报价', 'mailbox-1']) {
        expect(content).not.toContain(secret)
        expect(Buffer.from(content, 'base64').toString()).not.toContain(secret)
        expect(file).not.toContain(secret)
      }
    }
  })

  it('writes nothing at all when the system cannot encrypt', async () => {
    for (const storage of [fakeStorage(7, false), { ...fakeStorage(), getSelectedStorageBackend: () => 'basic_text' }]) {
      const store = open({ storage })
      expect(store.sessionOnly).toBe(true)
      await store.saveProfile(profile)
      await store.saveReport(report)
      await store.saveReminders([reminder])
      expect(await store.load()).toEqual({ profile: null, isProfileLost: false, reports: [], reminders: [] })
    }
    expect(await listFiles()).toEqual([])
  })

  it('does not invite a fresh setup when system encryption becomes unavailable for an existing profile', async () => {
    await open().saveProfile(profile)
    const locked = open({ storage: fakeStorage(7, false) })
    await expect(locked.load()).rejects.toThrow('系统暂时无法解锁')
    const bench = await createMailBench({ createStore: () => locked })
    expect(await bench.service.readNotices()).toMatchObject({ readIssue: 'storage-unavailable', reports: [] })
    expect((await bench.service.getState()).ok).toBe(false)
    await bench.service.dispose()
    expect((await open().load()).profile).toEqual(profile)
  })

  it('keeps accounts apart, even when a folder was copied over', async () => {
    await open().saveReport(report)
    const other = { realmId: 'xm-account', userId: '43' } as const
    expect((await open({ owner: other }).load()).reports).toEqual([])
    await open({ owner: other }).saveReport({ ...report, reportId: 'report-0002' })
    const files = await listFiles()
    const [mine, theirs] = [files.find((file) => file.includes('user-42'))!, files.find((file) => file.includes('user-43'))!]
    await writeFile(theirs, await readFile(mine))
    expect((await open({ owner: other }).load()).reports).toEqual([])
    expect(() => open({ owner: { realmId: 'xm-account', userId: '../42' } })).toThrow()
  })

  it('refuses to write once the account is gone', async () => {
    const store = open()
    await store.saveReport(report)
    current = false
    await expect(store.saveProfile(profile)).rejects.toBeInstanceOf(MailStoreError)
    expect(await listFiles()).toHaveLength(1)
  })

  it('treats what it cannot decrypt as missing and clears it only after a while', async () => {
    await open().saveReport(report)
    const locked = open({ storage: fakeStorage(9) })
    expect(await locked.load()).toEqual({ profile: null, isProfileLost: false, reports: [], reminders: [] })
    const [file] = await listFiles()
    expect(file).toBeDefined()
    const old = new Date(Date.now() - 9 * 86_400_000)
    await utimes(file!, old, old)
    await locked.load()
    expect(await listFiles()).toEqual([])
  })

  it('tells settings it cannot read from settings that were never there', async () => {
    await open().saveProfile(profile)
    await open().saveReport(report)
    expect(await open({ storage: fakeStorage(9) }).load()).toEqual({ profile: null, isProfileLost: true, reports: [], reminders: [] })
    // 只有设置那份坏了，汇报照样读得到。
    const file = (await listFiles()).find((name) => name.endsWith('profile.dat'))
    await writeFile(file!, 'broken')
    expect(await open().load()).toEqual({ profile: null, isProfileLost: true, reports: [report], reminders: [] })
  })

  it('refuses report names that could leave the folder', async () => {
    expect(() => open().removeReport('../../profile')).toThrow(MailStoreError)
    await expect(async () => open().saveReport({ ...report, reportId: '..' })).rejects.toBeInstanceOf(MailStoreError)
  })

  it('says so instead of saving something it could not read back', async () => {
    await expect(open().saveReport({ ...report, date: 'soon' })).rejects.toBeInstanceOf(MailStoreError)
    expect(await listFiles()).toEqual([])
  })
})

describe('record parsing', () => {
  it('protects a category that is missing from an old file', () => {
    expect(parseMailProfile({ ...profile, filtered: { bank: false } })!.filtered).toEqual({ bank: false, medical: true, payroll: true })
    expect(parseMailProfile({ ...profile, filtered: undefined })!.filtered).toEqual({ bank: true, medical: true, payroll: true })
  })

  it('never throws, whatever is in the file', () => {
    fc.assert(fc.property(fc.anything(), (value) => {
      parseMailProfile(value)
      parseMailHistory(value)
      parseMailReport(value)
      parseMailReminders(value)
    }))
    const keys = Object.keys(report) as (keyof StoredReport)[]
    fc.assert(fc.property(fc.constantFrom(...keys), fc.anything(), (key, value) => { parseMailReport({ ...report, [key]: value }) }))
    fc.assert(fc.property(fc.constantFrom(...Object.keys(mail)), fc.jsonValue(), (key, value) => { parseMailReport({ ...report, mails: [{ ...mail, [key]: value }] }) }))
  })
})
