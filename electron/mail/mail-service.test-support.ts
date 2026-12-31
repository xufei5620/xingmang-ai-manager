import type { AiChatMessage } from '../ai-chat-protocol'
import type { UnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import { realmOwnerKey } from '../realm-account'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import type { MailAiFamily, MailEvent, MailProviderId, MailReminder, MailReport } from '../ui-bridge/core/mail-contract'
import { createFakeMailbox, type FakeMail, type FakeMailbox } from './mailbox-server.test-support'
import type { MailModelClient } from './mail-ai'
import { parseMailHistory, parseMailProfile, parseMailReminders, parseMailReport, parseReminderInbox, reportForStorage } from './mail-records'
import { createMailService, type MailService, type MailServiceOptions } from './mail-service'
import { MailStoreError, type MailStore } from './mail-store'

export type FakeRequestKind = 'digest' | 'draft' | 'translate'

export interface FakeModelCall {
  readonly kind: FakeRequestKind
  readonly family: MailAiFamily
  readonly messages: readonly AiChatMessage[]
  /** 发出去的每一段邮件内容。 */
  readonly mails: readonly Record<string, unknown>[]
  readonly answerTokens?: number
}

export type FakeAnswer = string | { readonly kind: 'not-sent' | 'rejected' | 'unknown'; readonly reason: string } | 'hang'

export interface FakeModel extends MailModelClient {
  readonly calls: FakeModelCall[]
  answer: (call: FakeModelCall) => FakeAnswer | Promise<FakeAnswer>
  options: { family: MailAiFamily; displayName: string; available: boolean; unavailableReason: string | null }[]
  listCount: number
  /** 选好信以后、交出去之前插进来的一步。 */
  beforeHandOver: (() => Promise<void>) | null
}

function readKind(messages: readonly AiChatMessage[]): FakeRequestKind {
  const [system] = messages
  return system?.content.includes('回信的草稿') ? 'draft' : system?.content.includes('逐段翻译') ? 'translate' : 'digest'
}

function readMails(messages: readonly AiChatMessage[]): Record<string, unknown>[] {
  return messages.slice(1).flatMap(({ content }) => [...content.matchAll(/<mail_[a-z0-9]+>\n(.*?)\n<\/mail_[a-z0-9]+>/gs)].map((match) => JSON.parse(match[1]!) as Record<string, unknown>))
}

export function digestAnswer(mails: readonly Record<string, unknown>[], change: (mail: Record<string, unknown>) => Record<string, unknown> | null = () => ({})): string {
  return JSON.stringify({
    items: mails.flatMap((mail) => {
      const changed = change(mail)
      return changed ? [{ mailId: mail.mailId, category: 'reply', summary: `处理 ${String(mail.subject)}`, quote: String(mail.text).slice(0, 40), deadline: null, replies: ['可以', '婉拒'], scam: null, ...changed }] : []
    }),
  })
}

export function answerNormally({ kind, mails }: FakeModelCall): FakeAnswer {
  if (kind === 'draft') return JSON.stringify({ draft: '您好，可以。', meaning: null })
  if (kind === 'translate') return JSON.stringify({ subject: '译文', paragraphs: (mails[0]!.paragraphs as { index: number }[]).map(({ index }) => ({ index, text: '译文' })) })
  return digestAnswer(mails)
}

export function createFakeModel(): FakeModel {
  const model: FakeModel = {
    calls: [], answer: answerNormally, listCount: 0, beforeHandOver: null,
    options: [{ family: 'deepseek', displayName: 'DeepSeek', available: true, unavailableReason: null }, { family: 'claude', displayName: 'Claude', available: true, unavailableReason: null }],
    listOptions() {
      model.listCount += 1
      return Promise.resolve(model.options)
    },
    async complete({ family, messages, signal, answerTokens, onHandedOver }) {
      if (signal.aborted) throw Object.assign(new Error('canceled'), { kind: 'not-sent', reason: 'canceled' })
      await model.beforeHandOver?.()
      await onHandedOver()
      const call: FakeModelCall = { kind: readKind(messages), family, messages, mails: readMails(messages), answerTokens }
      model.calls.push(call)
      const answer = await model.answer(call)
      if (answer === 'hang') {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
        throw Object.assign(new Error('canceled'), { kind: 'unknown', reason: 'canceled' })
      }
      if (typeof answer !== 'string') throw Object.assign(new Error('failed'), answer)
      return answer
    },
  }
  return model
}

/** 一块假硬盘：写进去的是文字，读出来重新解析，跟真的一样会丢掉没存的。 */
export interface FakeDisk {
  readonly files: Map<string, string>
  isBroken: boolean
  isEncrypted: boolean
  /** 设置那一份在，但解不开。重新写过就又读得懂了。 */
  isProfileLost: boolean
}

export function createFakeDisk(): FakeDisk {
  return { files: new Map(), isBroken: false, isEncrypted: true, isProfileLost: false }
}

function createDiskStore(disk: FakeDisk, owner: string, isCurrent: () => boolean, onUse: () => void): MailStore {
  const read = <T>(name: string, parse: (value: unknown) => T | null): T | null => {
    const content = disk.files.get(`${owner}/${name}`)
    if (content === undefined) return null
    const value = parse(JSON.parse(content))
    if (value === null) throw new Error(`cannot read back ${name}`)
    return value
  }
  const run = async (work: () => void) => {
    onUse()
    await Promise.resolve()
    if (!disk.isEncrypted) return
    if (disk.isBroken) throw new MailStoreError('邮件汇报保存失败')
    if (!isCurrent()) throw new MailStoreError('账号已切换')
    work()
  }
  const write = (name: string, content: unknown) => run(() => { disk.files.set(`${owner}/${name}`, JSON.stringify(content)) })
  return {
    sessionOnly: !disk.isEncrypted,
    async readProfile() {
      onUse()
      if (disk.isBroken || disk.isProfileLost) throw new MailStoreError('邮箱设置读取失败')
      return read('profile', parseMailProfile)
    },
    async load() {
      onUse()
      await Promise.resolve()
      if (disk.isBroken) throw new MailStoreError('邮件汇报读取失败')
      const reports = [...disk.files.keys()].filter((name) => name.startsWith(`${owner}/reports/`)).map((name) => read(name.slice(owner.length + 1), parseMailReport)!)
      return { profile: disk.isProfileLost ? null : read('profile', parseMailProfile), isProfileLost: disk.isProfileLost, reports, reminders: read('reminders', parseMailReminders) ?? [], delivered: read('inbox', parseReminderInbox) ?? [], history: read('history', parseMailHistory) ?? undefined }
    },
    async saveProfile(profile) {
      await write('profile', profile)
      disk.isProfileLost = false
    },
    saveHistory: (history) => write('history', history),
    saveReport: (report) => write(`reports/${report.reportId}`, reportForStorage(report)),
    removeReport: (reportId) => run(() => { disk.files.delete(`${owner}/reports/${reportId}`) }),
    saveReminders: (reminders) => reminders.length === 0 ? run(() => { disk.files.delete(`${owner}/reminders`) }) : write('reminders', { reminders }),
    saveReminderInbox: (delivered) => delivered.length === 0 ? run(() => { disk.files.delete(`${owner}/inbox`) }) : write('inbox', { delivered }),
  }
}

interface FakeTimer {
  readonly at: number
  readonly callback: () => void
}

export const leaseA: UiAccountLease = { siteId: 'xm', userId: 1, sessionRevision: 1 }
export const leaseB: UiAccountLease = { siteId: 'xm', userId: 2, sessionRevision: 2 }

export interface MailBenchOptions {
  readonly createStore?: MailServiceOptions['createStore']
  readonly disk?: FakeDisk
  readonly now?: Date
  readonly servers?: Partial<Record<MailProviderId, FakeMailbox>>
}

const hostOf: Readonly<Record<string, MailProviderId>> = { 'imap.qq.com': 'qq', 'imap.163.com': 'netease', 'imap.mail.me.com': 'icloud', 'imap.gmail.com': 'gmail' }
export const addressOf: Readonly<Record<MailProviderId, string>> = { qq: 'lin@qq.com', netease: 'lin@163.com', icloud: 'lin@icloud.com', gmail: 'lin@gmail.com' }
export const credential = 'abcdefghijklmnop'
/** 苹果那边只认自己给出的样子，中间带横线。 */
const appleCredential = 'abcd-efgh-ijkl-mnop'

export interface MailBench {
  readonly service: MailService
  readonly model: FakeModel
  readonly disk: FakeDisk
  readonly servers: Record<MailProviderId, FakeMailbox>
  readonly events: MailEvent[]
  readonly notices: Pick<MailReminder, 'reminderId' | 'dueDate'>[]
  readonly noticeViews: boolean[]
  readonly errors: unknown[]
  readonly opened: string[]
  readonly acquired: number[]
  featureOff: string | null
  clock: Date
  readonly timers: Set<FakeTimer>
  /** 往前走，到点的定时器依次响，每响一次等它做完。 */
  advance(ms: number): Promise<void>
  /** 等在做的都做完。 */
  settle(): Promise<void>
  until(condition: () => boolean): Promise<void>
  /** 等第一条提醒或报错。真的写盘的用例用它：一来就醒，不按圈数猜，慢的机器上写一次要好几秒。 */
  noticed(): Promise<void>
  connect(providerId?: MailProviderId): Promise<string>
  accept(): Promise<MailReport>
  runNow(): Promise<MailReport>
  latest(): Promise<MailReport>
}

export function mailFrom(uid: number, receivedAt: Date, change: Partial<FakeMail> = {}): FakeMail {
  return { uid, receivedAt, from: '陈越 <chen@example.test>', subject: `茶杯 ${uid}`, text: `请在周五下班前提供第 ${uid} 份报价，谢谢。`, ...change }
}

export function unwrap<T>(result: UiResult<T, string>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.customerMessage}`)
  return result.data
}

export function codeOf(result: UiResult<unknown, string>): string {
  return result.ok ? 'ok' : result.error.code
}

/** 一圈能走完这时候排着的所有 promise 和 nextTick。 */
function waitOneRound(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve) })
}

let requestCount = 0
export function nextRequestId(): string {
  requestCount += 1
  return `click-${requestCount}`
}

export async function createMailBench(options: MailBenchOptions = {}): Promise<MailBench> {
  const model = createFakeModel()
  const disk = options.disk ?? createFakeDisk()
  const servers = Object.fromEntries((['qq', 'netease', 'icloud', 'gmail'] as const).map((id) => [id, options.servers?.[id] ?? createFakeMailbox({ mails: [], credential: id === 'icloud' ? appleCredential : credential })])) as Record<MailProviderId, FakeMailbox>
  const timers = new Set<FakeTimer>()
  const events: MailEvent[] = []
  const notices: Pick<MailReminder, 'reminderId' | 'dueDate'>[] = []
  const errors: unknown[] = []
  const listeners = new Set<() => void>()
  const opened: string[] = []
  const acquired: number[] = []
  // 碰过几次外面的东西：硬盘、邮箱、模型、开关、通知。
  let uses = 0
  const countUse = () => { uses += 1 }
  const limiter: UnattendedRateLimiter = {
    acquire() {
      countUse()
      acquired.push(model.calls.length)
      return Promise.resolve()
    },
  }
  const setTimer = (callback: () => void, delayMs: number) => {
    const timer = { at: bench.clock.getTime() + delayMs, callback }
    timers.add(timer)
    return () => { timers.delete(timer) }
  }
  const bench: MailBench = {
    service: undefined as unknown as MailService, model, disk, servers, events, notices, noticeViews: [], errors, opened, acquired, timers,
    featureOff: null,
    // 2026-12-23 是星期三。
    clock: options.now ?? new Date(2026, 11, 23, 9, 0),
    async settle() {
      let quiet = 0
      // 模型一直不回的用例等到头也就几百圈。
      for (let round = 0; round < 500 && quiet < 30; round += 1) {
        await waitOneRound()
        quiet = bench.service.countRunning() === 0 ? quiet + 1 : 0
      }
    },
    async until(condition) {
      for (let round = 0; round < 5_000 && !condition(); round += 1) await waitOneRound()
      if (!condition()) throw new Error('condition never became true')
    },
    noticed() {
      if (notices.length + errors.length > 0) return Promise.resolve()
      return new Promise((resolve) => { listeners.add(resolve) })
    },
    async advance(ms) {
      const target = bench.clock.getTime() + ms
      for (;;) {
        const [next] = [...timers].filter(({ at }) => at <= target).sort((left, right) => left.at - right.at)
        if (!next) break
        timers.delete(next)
        bench.clock = new Date(Math.max(next.at, bench.clock.getTime()))
        const usesBefore = uses
        next.callback()
        // 往前拨十几天，心跳要响几千次，几乎都是空响：什么都没碰、没有活在跑，就不用等满那三十圈。
        for (let round = 0; round < 3; round += 1) await waitOneRound()
        if (uses !== usesBefore || bench.service.countRunning() > 0) await bench.settle()
      }
      bench.clock = new Date(target)
      await bench.settle()
    },
    async connect(providerId = 'qq') {
      const { mailboxId } = unwrap(await bench.service.connectMailbox({ providerId, address: addressOf[providerId], credential }))
      await bench.settle()
      return mailboxId
    },
    async accept() {
      unwrap(await bench.service.acceptAndStart({ clientRequestId: nextRequestId(), aiFamily: 'deepseek' }))
      await bench.settle()
      return bench.latest()
    },
    async runNow() {
      unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
      await bench.settle()
      return bench.latest()
    },
    async latest() {
      const { reports } = unwrap(await bench.service.getState())
      return unwrap(await bench.service.getReport({ reportId: reports[0]!.reportId }))
    },
  }
  const service = createMailService({
    createStore: options.createStore ?? ((owner, isCurrent) => createDiskStore(disk, realmOwnerKey(owner), isCurrent, countUse)),
    model: {
      listOptions(...values) {
        countUse()
        return model.listOptions(...values)
      },
      complete(...values) {
        countUse()
        return model.complete(...values)
      },
    },
    limiter, setTimer, startDelay: () => 0,
    now: () => bench.clock,
    readFeatureOff() {
      countUse()
      return Promise.resolve(bench.featureOff)
    },
    openUrl(url) {
      opened.push(url)
      return Promise.resolve(true)
    },
    notifyReminder(notice, viewingMail) {
      countUse()
      notices.push(notice)
      bench.noticeViews.push(viewingMail === true)
      for (const listener of listeners) listener()
    },
    onError(error) {
      countUse()
      errors.push(error)
      for (const listener of listeners) listener()
    },
    openSocket(host) {
      countUse()
      return servers[hostOf[host]!].openSocket(host)
    },
  })
  Object.assign(bench, { service })
  service.subscribe((event) => { events.push(event) })
  await service.switchAccount(leaseA)
  await bench.settle()
  return bench
}
