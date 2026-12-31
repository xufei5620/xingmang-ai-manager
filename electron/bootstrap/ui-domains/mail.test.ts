import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { safeStorage } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UI_DOMAIN_CAPABILITY_MATRIX } from '../../../xingmang/core/capability-matrix'
import { createFakeMailbox } from '../../mail/mailbox-server.test-support'
import { createMailStore } from '../../mail/mail-store'
import * as mail from '../../mail/mail-service'
import type { CustomerNotification } from '../../desktop-notifications'
import { attachRendererDelivery, detachRendererDelivery } from '../../platform/renderer-delivery-bridge'
import { createFakeModel, createMailBench, credential, digestAnswer, mailFrom, unwrap } from '../../mail/mail-service.test-support'
import type { RealmAccountOwner } from '../../realm-account'
import { createRemoteFeatureGate } from '../../remote-feature-gate'
import { RemoteFeatureOffError } from '../../remote-features'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { MailEvent } from '../../ui-bridge/core/mail-contract'
import { mailDomain } from '../../ui-bridge/domains/mail'
import { until } from '../../until.test-support'
import { createDomainFixture } from './domain-fixture.test-support'
import { createMailDomainRuntime, createMailRuntime, describeReminder } from './mail'
import * as connected from './registry'
import type { UiAccountTicket, UiDomainEnvironment } from './types'
import { resolveUnattendedParts } from './unattended'

const system = vi.hoisted(() => ({ canEncrypt: true }))

vi.mock('electron', () => ({
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => system.canEncrypt,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(Buffer.from(text).toString('hex')),
    decryptString: (data: Buffer) => Buffer.from(data.toString(), 'hex').toString(),
  },
}))

const alice: UiAccountLease = { siteId: 'xm', userId: 1, sessionRevision: 1 }
const bob: UiAccountLease = { siteId: 'xm', userId: 2, sessionRevision: 2 }
const directories: string[] = []
const runtimes: Array<ReturnType<typeof createMailRuntime>> = []

async function createFixture(savedDirectory?: string, expiredOwner?: RealmAccountOwner, inFront = false) {
  const userDataDirectory = savedDirectory ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mail-')))
  if (!savedDirectory) directories.push(userDataDirectory)
  let lease: UiAccountLease | null = alice
  let isSwitching = false
  let isOff = false
  const mailbox = createFakeMailbox({ credential, mails: [mailFrom(1, new Date(Date.now() - 3_600_000)), mailFrom(2, new Date(Date.now() - 7_200_000))] })
  const sockets: Duplex[] = []
  const model = createFakeModel()
  const log = vi.fn()
  const notifyCustomer = vi.fn((_notice: CustomerNotification) => 'requested' as const)
  const notifyWhenAway = vi.fn((notice: CustomerNotification) => inFront ? 'ignored' as const : notifyCustomer(notice))
  let rejectSession: ((owner: RealmAccountOwner) => void) | null = null
  const openExternal = vi.fn(async () => undefined)
  const runtime = createMailRuntime({
    userDataDirectory,
    runtimeLog: { log, exception: vi.fn() },
    accountSessionReady: Promise.resolve(),
    captureAccount: () => {
      const captured = lease
      return captured && !isSwitching ? { lease: captured, isCurrent: () => !isSwitching && lease === captured } : null
    },
    notifyCustomer, notifyWhenAway,
    hostOptions: {
      realmAccounts: {
        onSessionExpired(listener: (owner: RealmAccountOwner) => void) {
          rejectSession = listener
          if (expiredOwner) listener(expiredOwner)
          return () => { rejectSession = null }
        },
      },
      externalShell: { openExternal, openPath: vi.fn() },
      remoteFeatures: { assertOn(_feature, message) { if (isOff) throw new RemoteFeatureOffError(message); return undefined } },
    },
  }, { model, limiter: { acquire: async () => undefined },
    openSocket(host) {
      const socket = mailbox.openSocket(host)
      sockets.push(socket)
      return socket
    },
  })
  runtimes.push(runtime)
  const events: MailEvent[] = []
  runtime.service.subscribe((event) => { events.push(event) })
  await until(async () => expect((await runtime.service.getState()).ok).toBe(true))
  async function beginSwitch(): Promise<void> {
    isSwitching = true
    await runtime.quiesce?.()
  }
  function finishSwitch(next: UiAccountLease | null): void {
    const previous = lease
    lease = next
    isSwitching = false
    if (next !== previous) runtime.accountChanged?.({ lease: next, previous, userChanged: true })
    runtime.transitionSettled?.()
  }
  return {
    runtime, mailbox, sockets, model, log, notifyCustomer, notifyWhenAway, openExternal, events, userDataDirectory, beginSwitch, finishSwitch,
    /** 停着的时候会叫到它的都来一遍：联网、睡醒、密码输错没换成、续期。哪一样都不该把它叫起来。 */
    async knock() {
      runtime.online?.()
      runtime.resumed?.()
      await beginSwitch()
      finishSwitch(lease)
      await waitForDisk()
      expect((await runtime.service.getState()).ok).toBe(false)
      runtime.accountChanged?.({ lease, previous: lease, userChanged: false })
      await waitForDisk()
      expect((await runtime.service.getState()).ok).toBe(false)
    },
    switchOff() { isOff = true },
    rejectSession(owner: RealmAccountOwner) {
      rejectSession?.(owner)
    },
    expire() {
      // A rejected session outside a login transition only notifies accountChanged.
      const previous = lease
      lease = null
      runtime.accountChanged?.({ lease, previous, userChanged: previous !== null })
    },
    connect: async () => unwrap(await runtime.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential })),
    async switchTo(next: UiAccountLease | null) {
      await beginSwitch()
      finishSwitch(next)
      if (next) await until(async () => expect((await runtime.service.getState()).ok).toBe(true))
    },
    renew(next: UiAccountLease) {
      const previous = lease
      lease = next
      runtime.accountChanged?.({ lease: next, previous, userChanged: false })
    },
    async finish() {
      await until(() => expect(runtime.activeWork?.()).toEqual([{ label: '邮件汇报', count: 0, mayCost: false }]))
    },
  }
}

afterEach(async () => {
  system.canEncrypt = true
  // 连上邮箱以后它在后台接着写存档。先停下来等写完，不然删文件夹时又多出一份，删不掉。
  for (const runtime of runtimes.splice(0)) {
    await runtime.prepareToQuit?.()
    runtime.dispose?.()
  }
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

describe('mail runtime', () => {
  it('does not add a desktop notification when the reminder is shown in the foreground', async () => {
    const factory = vi.spyOn(mail, 'createMailService')
    try {
      const fixture = await createFixture(undefined, undefined, true)
      const notify = factory.mock.calls[0][0].notifyReminder
      notify({ reminderId: 'due-mail', dueDate: '2027-01-02' }, true)
      expect(fixture.notifyCustomer).not.toHaveBeenCalled()
      expect(fixture.notifyWhenAway).toHaveBeenCalledOnce()
      notify({ reminderId: 'other-mail', dueDate: '2027-01-02' }, false)
      expect(fixture.notifyCustomer).toHaveBeenCalledOnce()
    } finally {
      factory.mockRestore()
    }
  })

  it('respects task preferences for reminders and opens mail only for the original account', async () => {
    const factory = vi.spyOn(mail, 'createMailService')
    const open = vi.fn()
    const sendNow = (_key: string, send: () => void) => send()
    attachRendererDelivery(sendNow, open)
    const fixture = await createFixture()
    try {
      factory.mock.calls[0][0].notifyReminder({ reminderId: 'm1', dueDate: '2027-01-02' })
      const [notice] = fixture.notifyCustomer.mock.calls[0]
      expect(notice).toMatchObject({ kind: 'task', title: '邮件提醒', body: '有一封邮件将于 1 月 2 日到期' })
      notice.onClick?.()
      await fixture.switchTo(bob)
      notice.onClick?.()
      expect(open.mock.calls).toEqual([['mail']])
    } finally {
      detachRendererDelivery(sendNow)
      factory.mockRestore()
      await fixture.runtime.dispose?.()
    }
  })

  it('waits a full half minute after a short nap even when the route listener reports online first', async () => {
    const bench = await createMailBench({ now: new Date(2026, 11, 27, 7, 59) })
    const mailbox = bench.servers.qq
    mailbox.options.mails.push(mailFrom(1, new Date(bench.clock.getTime() - 3_600_000)))
    await bench.connect()
    await bench.accept()
    const factory = vi.spyOn(mail, 'createMailService').mockReturnValue(bench.service)
    try {
      const runtime = createMailRuntime({
        userDataDirectory: '', runtimeLog: { log: vi.fn(), exception: vi.fn() }, accountSessionReady: Promise.resolve(),
        captureAccount: () => ({ lease: alice, isCurrent: () => true }), notifyCustomer: () => 'requested', notifyWhenAway: () => 'requested', hostOptions: {},
      }, { model: bench.model, limiter: { acquire: async () => undefined } })
      const visits = mailbox.hosts.length
      mailbox.options.mails.push(mailFrom(2, bench.clock))
      await bench.advance(59_000)
      bench.clock = new Date(bench.clock.getTime() + 2_000)
      runtime.online?.()
      runtime.resumed?.()
      await bench.advance(20_000)
      runtime.online?.()
      await bench.advance(9_999)
      expect(mailbox.hosts).toHaveLength(visits)
      await bench.advance(1)
      expect(bench.model.calls).toHaveLength(2)
      expect(mailbox.hosts).toHaveLength(visits + 1)
      runtime.dispose?.()
    } finally {
      factory.mockRestore()
    }
  })

  it('sorts the mail out, keeps it over a restart and writes nothing readable to disk or log', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    const changed = vi.fn()
    const stopListening = fixture.runtime.messages!.subscribe(changed)
    await fixture.connect()
    expect(await fixture.runtime.messages!.read()).toEqual([])
    unwrap(await service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    expect(fixture.runtime.activeWork?.()).toMatchObject([{ label: '邮件汇报', count: 1 }])
    changed.mockClear()
    await fixture.finish()
    await until(() => expect(changed).toHaveBeenCalledWith(null))
    stopListening()
    expect(await fixture.runtime.messages!.read()).toMatchObject([{ category: 'task', detail: '汇报已生成，2 封待回复', target: { page: 'mail' } }])
    const { reports } = unwrap(await service.getState())
    expect(unwrap(await service.getReport({ reportId: reports[0]!.reportId }))).toMatchObject({ status: 'ready', receivedCount: 2 })
    await fixture.runtime.prepareToQuit?.()

    const files = fs.readdirSync(fixture.userDataDirectory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    expect(files.length).toBeGreaterThan(1)
    const written = files.map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).join('\n')
    const logged = JSON.stringify(fixture.log.mock.calls)
    expect(logged).toContain('mail.run-finished')
    for (const secret of [credential, 'lin@qq.com', 'chen@example.test', '茶杯', fixture.userDataDirectory]) {
      expect(written).not.toContain(secret)
      expect(logged).not.toContain(secret)
    }
  })

  it('asks through the way to the model that all unattended work shares', async () => {
    const mailbox = createFakeMailbox({ credential, mails: [mailFrom(1, new Date(Date.now() - 3_600_000))] })
    const asked: { group: string; model: string; content: string }[] = []
    const notifyCustomer = vi.fn(() => 'requested' as const)
    const userDataDirectory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mail-')))
    directories.push(userDataDirectory)
    const environment = {
      userDataDirectory, runtimeLog: { log: vi.fn(), exception: vi.fn() }, accountSessionReady: Promise.resolve(), notifyCustomer, hostOptions: {}, remoteFeatures: createRemoteFeatureGate(),
      readAccountLease: () => alice,
      captureAccount: (): UiAccountTicket => ({ lease: alice, isCurrent: () => true }),
      currentBusiness: () => ({
        chatCredentials: { listGroups: async () => [{ name: 'default' }], prepareGroup: async () => ({ models: ['deepseek-v3', 'claude-sonnet-4-5'] }) },
        chatService: {
          async completeOnce({ group, model, messages, beforeSend, billing }: { group: string; model: string; messages: { content: string }[]; beforeSend(): Promise<void>; billing: { onRelayDispatch(sent: boolean): void } }) {
            await beforeSend()
            billing.onRelayDispatch(true)
            const content = messages.map((message) => message.content).join('\n')
            asked.push({ group, model, content })
            return digestAnswer([...content.matchAll(/<mail_[a-z0-9]+>\n(.*?)\n<\/mail_[a-z0-9]+>/gs)].map((match) => JSON.parse(match[1]!) as Record<string, unknown>))
          },
        },
      }),
    } as unknown as UiDomainEnvironment
    const runtime = createMailRuntime(environment, { ...resolveUnattendedParts(environment), openSocket: mailbox.openSocket })
    await until(async () => expect((await runtime.service.getState()).ok).toBe(true))
    unwrap(await runtime.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential }))
    expect(unwrap(await runtime.service.getState()).aiOptions.filter(({ available }) => available).map(({ family }) => family)).toEqual(['deepseek', 'claude'])
    unwrap(await runtime.service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    await until(async () => expect(unwrap(await runtime.service.getState()).reports).toMatchObject([{ status: 'ready', pendingReplyCount: 1 }]))
    expect(asked).toMatchObject([{ group: 'default', model: 'deepseek-v3', content: expect.stringContaining('茶杯 1') as string }])
    expect(asked[0]!.content).not.toContain('chen@example.test')
    runtime.dispose?.()
  })

  it('is built from the environment every domain gets', async () => {
    const userDataDirectory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mail-')))
    directories.push(userDataDirectory)
    const runtime = createMailDomainRuntime({
      userDataDirectory, runtimeLog: { log: vi.fn(), exception: vi.fn() }, accountSessionReady: Promise.resolve(), hostOptions: {}, readAccountLease: () => null, captureAccount: () => null,
    } as unknown as UiDomainEnvironment)
    expect(await runtime.service.getState()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    runtime.dispose?.()
  })

  it('stops for the next account and writes nothing of it there', async () => {
    const fixture = await createFixture()
    await fixture.connect()
    fixture.model.answer = () => 'hang'
    unwrap(await fixture.runtime.service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    await until(() => expect(fixture.model.calls).toHaveLength(1))
    expect(fixture.runtime.activeWork?.()).toEqual([{ label: '邮件汇报', count: 1, mayCost: true }])
    await fixture.switchTo(bob)
    fixture.events.length = 0
    await fixture.finish()
    expect(unwrap(await fixture.runtime.service.getState())).toMatchObject({ mailboxes: [], reports: [] })
    expect(fixture.events.every(({ sessionRevision }) => sessionRevision === bob.sessionRevision)).toBe(true)
    await fixture.switchTo({ ...alice, sessionRevision: 3 })
    expect(unwrap(await fixture.runtime.service.getState()).reports).toMatchObject([{ status: 'result-unknown' }])
    expect(fixture.model.calls).toHaveLength(1)
    await fixture.switchTo(null)
    expect(await fixture.runtime.service.getState()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it('hangs up and keeps nothing half-read when the customer leaves while mail is coming in', async () => {
    for (const leaving of ['another account', 'sign-out', 'disconnect', 'quit'] as const) {
      const fixture = await createFixture()
      const { service } = fixture.runtime
      const { mailboxId } = await fixture.connect()
      await until(() => expect(fixture.sockets.every(({ destroyed }) => destroyed)).toBe(true))
      fixture.mailbox.options.answer = (command) => command === 'UID SEARCH' ? 'silent' : undefined
      unwrap(await service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
      await until(() => expect(fixture.mailbox.commands.at(-1)).toContain('UID SEARCH'))
      expect(fixture.runtime.activeWork?.(), leaving).toEqual([{ label: '邮件汇报', count: 1, mayCost: false }])

      if (leaving === 'quit') await fixture.runtime.prepareToQuit?.()
      else if (leaving === 'disconnect') expect(unwrap(await service.disconnectMailbox({ mailboxId }))).toMatchObject({ mailboxes: [], reports: [], enabled: false })
      else await fixture.switchTo(leaving === 'sign-out' ? null : bob)
      expect(fixture.sockets.every(({ destroyed }) => destroyed), leaving).toBe(true)
      await fixture.finish()
      expect(fixture.log.mock.calls.filter(([level]) => level === 'error'), leaving).toEqual([])
      expect(fixture.model.calls, leaving).toEqual([])
      if (leaving === 'another account') expect(unwrap(await service.getState())).toMatchObject({ mailboxes: [], reports: [], enabled: false })
      if (leaving === 'disconnect' || leaving === 'quit') continue

      // 回来以后还能接着用，没有一份永远在转圈的。
      fixture.mailbox.options.answer = undefined
      await fixture.switchTo({ ...alice, sessionRevision: 9 })
      expect(unwrap(await service.getState()), leaving).toMatchObject({ runningReportId: null, enabled: true })
      unwrap(await service.runNow({ clientRequestId: 'click-2' }))
      await fixture.finish()
      expect(unwrap(await service.getState()).reports, leaving).toMatchObject([{ status: 'ready' }])
      expect(fixture.model.calls, leaving).toHaveLength(1)
    }
  })

  it('keeps the mailbox after a mistyped password on a computer that cannot encrypt', async () => {
    system.canEncrypt = false
    const fixture = await createFixture()
    await fixture.connect()
    await fixture.switchTo(alice)
    expect(unwrap(await fixture.runtime.service.getState())).toMatchObject({ sessionOnly: true, mailboxes: [{ health: 'ok' }] })
    await fixture.switchTo(null)
    await fixture.switchTo(alice)
    expect(unwrap(await fixture.runtime.service.getState()).mailboxes).toEqual([])
    expect(fs.readdirSync(fixture.userDataDirectory)).toEqual([])
  })

  it('goes on when the same customer renews the sign-in', async () => {
    const fixture = await createFixture()
    await fixture.connect()
    unwrap(await fixture.runtime.service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    fixture.renew({ ...alice, sessionRevision: 9 })
    await fixture.finish()
    expect(unwrap(await fixture.runtime.service.getState()).reports).toMatchObject([{ status: 'ready' }])
    expect(fixture.events.at(-1)?.sessionRevision).toBe(9)
  })

  it.each([
    ['163.com', 'credential', 'https://mail.163.com/'],
    ['126.com', 'credential-126', 'https://mail.126.com/'],
    ['yeah.net', 'credential-yeah', 'https://mail.yeah.net/'],
  ] as const)('opens the matching setup and connected inbox for %s', async (suffix, page, url) => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    unwrap(await service.openWebmail({ providerId: 'netease', page }))
    unwrap(await service.connectMailbox({ providerId: 'netease', address: `lin@${suffix.toUpperCase()}`, credential }))
    unwrap(await service.openWebmail({ providerId: 'netease', page: 'inbox' }))
    expect(fixture.openExternal.mock.calls).toEqual([[url], [url]])
  })

  it('opens Google account security separately from creating an app password', async () => {
    const fixture = await createFixture()
    for (const page of ['two-step', 'credential'] as const) unwrap(await fixture.runtime.service.openWebmail({ providerId: 'gmail', page }))
    expect(fixture.openExternal.mock.calls).toEqual([['https://myaccount.google.com/security'], ['https://myaccount.google.com/apppasswords']])
  })

  it('opens only the pages on its own list', async () => {
    const fixture = await createFixture()
    unwrap(await fixture.runtime.service.openWebmail({ providerId: 'qq', page: 'credential' }))
    expect(fixture.openExternal.mock.calls).toEqual([['https://mail.qq.com/']])
    fixture.openExternal.mockRejectedValueOnce(new Error('C:\\Users\\someone'))
    expect(await fixture.runtime.service.openWebmail({ providerId: 'qq', page: 'inbox' })).toMatchObject({ ok: false, error: { customerMessage: '无法打开浏览器，请手动打开邮箱网页' } })
  })

  it('does nothing new once switched off by the server', async () => {
    const fixture = await createFixture()
    fixture.switchOff()
    expect(await fixture.runtime.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential })).toMatchObject({ ok: false, error: { code: 'FEATURE_OFF', customerMessage: '邮件汇报已暂时停用，修复后将自动恢复。' } })
    expect(fixture.mailbox.hosts).toEqual([])
  })

  it('leaves no timer behind', async () => {
    const fixture = await createFixture()
    await fixture.connect()
    unwrap(await fixture.runtime.service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    await fixture.finish()
    const clear = vi.spyOn(globalThis, 'clearTimeout')
    const start = vi.spyOn(globalThis, 'setTimeout')
    fixture.runtime.dispose?.()
    await until(async () => expect((await fixture.runtime.service.getState()).ok).toBe(false))
    expect(clear).toHaveBeenCalled()
    start.mockClear()
    fixture.runtime.online?.()
    fixture.runtime.transitionSettled?.()
    await new Promise((resolve) => { setImmediate(resolve) })
    expect(start).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it('says in a system notification only that something is due', () => {
    expect(describeReminder('2027-01-02')).toBe('有一封邮件将于 1 月 2 日到期')
    expect(describeReminder('x')).toBe('有一封邮件即将到期')
  })
})

describe('mail after a pause', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 27, 7, 0) }) })
  afterEach(() => { vi.useRealTimers() })

  /** 连好邮箱，早上 7 点整理过一次。往后每天 8 点自己来。 */
  async function openConnected() {
    const fixture = await createFixture()
    await fixture.connect()
    unwrap(await fixture.runtime.service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    return fixture
  }

  /** 走到下一个早上 8 点，自己开始整理了就停手：假时间走得比真的收信快，再走下去会被当成连不上。 */
  async function waitForMorningRun({ runtime }: Awaited<ReturnType<typeof createFixture>>): Promise<void> {
    const morning = new Date()
    if (morning.getHours() >= 8) morning.setDate(morning.getDate() + 1)
    await vi.advanceTimersByTimeAsync(morning.setHours(8, 0, 0, 0) - Date.now())
    for (let second = 0; second < 300 && runtime.activeWork!()[0]!.count === 0; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000)
      await waitForDisk()
    }
  }

  it('hangs up on expiry without quiesce and skips a missed morning when the same customer signs back in', async () => {
    system.canEncrypt = false
    const fixture = await openConnected()
    const { runtime, mailbox, model, sockets, log } = fixture
    await fixture.finish()
    mailbox.options.answer = (command) => command === 'UID SEARCH' ? 'silent' : undefined
    const visits = mailbox.hosts.length
    unwrap(await runtime.service.runNow({ clientRequestId: 'click-2' }))
    await until(() => expect(mailbox.hosts).toHaveLength(visits + 1))
    await until(() => expect(mailbox.commands.at(-1)).toContain('UID SEARCH'))
    fixture.expire()
    expect(sockets.at(-1)?.destroyed).toBe(true)
    fixture.expire()
    runtime.online?.()
    runtime.resumed?.()
    await waitForDisk()
    mailbox.options.answer = undefined
    mailbox.options.mails.push(mailFrom(3, new Date()))
    await vi.advanceTimersByTimeAsync(2 * 3_600_000)
    expect(await runtime.service.getState()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(vi.getTimerCount()).toBe(0)
    expect(mailbox.hosts).toHaveLength(visits + 1)
    expect(model.calls).toHaveLength(1)
    expect(log.mock.calls.filter(([level]) => level === 'error')).toEqual([])

    // 第一次密码输错，仍然没有登录。
    await fixture.switchTo(null)
    await fixture.switchTo({ ...alice, sessionRevision: 3 })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(unwrap(await runtime.service.getState())).toMatchObject({ enabled: true, mailboxes: [{ health: 'ok' }], reports: [{ status: 'ready' }] })
    expect(mailbox.hosts).toHaveLength(visits + 1)
    expect(model.calls).toHaveLength(1)
    mailbox.options.mails.push(mailFrom(4, new Date()))
    await waitForMorningRun(fixture)
    await fixture.finish()
    expect(mailbox.hosts).toHaveLength(visits + 2)
    expect(model.calls).toHaveLength(2)
    runtime.dispose?.()
  })

  it('hangs up as soon as the account rejects this owner, even before the next window event', async () => {
    const fixture = await openConnected()
    const { runtime, mailbox, sockets } = fixture
    try {
      await fixture.finish()
      mailbox.options.answer = (command) => command === 'UID SEARCH' ? 'silent' : undefined
      const visits = mailbox.hosts.length
      unwrap(await runtime.service.runNow({ clientRequestId: 'pending' }))
      await until(() => expect(mailbox.hosts).toHaveLength(visits + 1))
      await until(() => expect(mailbox.commands.at(-1)).toContain('UID SEARCH'))
      const socket = sockets.at(-1)!
      fixture.rejectSession({ realmId: 'api-account', userId: '1' })
      expect(socket.destroyed).toBe(false)
      fixture.rejectSession({ realmId: 'xm-account', userId: '1' })
      expect(socket.destroyed).toBe(true)
      runtime.online?.()
      runtime.resumed?.()
      await fixture.finish()
      expect(fixture.model.calls).toHaveLength(1)
    } finally {
      await runtime.prepareToQuit?.()
      runtime.dispose?.()
    }
  })

  it('skips a digest when the session was rejected before the mail service started', async () => {
    const fixture = await openConnected()
    await fixture.finish()
    await fixture.runtime.prepareToQuit?.()
    fixture.runtime.dispose?.()
    vi.setSystemTime(new Date(2026, 11, 27, 10))
    const owner = { realmId: 'xm-account', userId: '1' } as const
    const reopened = await createFixture(fixture.userDataDirectory, owner)
    try {
      const store = createMailStore({
        userDataDirectory: reopened.userDataDirectory, storage: safeStorage, owner, isCurrent: () => true,
      })
      expect((await store.load()).profile).toMatchObject({ after: '2026-12-27 10:00', owed: null })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(reopened.mailbox.hosts).toHaveLength(0)
      expect(reopened.model.calls).toHaveLength(0)
      reopened.mailbox.options.mails.push(mailFrom(3, new Date()))
      await waitForMorningRun(reopened)
      // 定时器响了要先写盘，写完才收信。还没开始收时 activeWork 也是零。
      await until(() => expect(reopened.mailbox.hosts).toHaveLength(1))
      await reopened.finish()
      expect(reopened.mailbox.hosts).toHaveLength(1)
      expect(reopened.model.calls).toHaveLength(1)
    } finally {
      await reopened.runtime.prepareToQuit?.()
      reopened.runtime.dispose?.()
    }
  })

  it('skips a missed digest even when restarted between expiry and signing back in', async () => {
    const fixture = await openConnected()
    await fixture.finish()
    fixture.expire()
    await fixture.runtime.prepareToQuit?.()
    fixture.runtime.dispose?.()
    vi.setSystemTime(new Date(2026, 11, 27, 10))
    const reopened = await createFixture(fixture.userDataDirectory)
    try {
      const store = createMailStore({
        userDataDirectory: reopened.userDataDirectory, storage: safeStorage, owner: { realmId: 'xm-account', userId: '1' }, isCurrent: () => true,
      })
      // 收信前还要异步写盘，单看模拟邮箱的访问次数会漏掉已经排上队的补跑。
      const { profile } = await store.load()
      expect([profile?.after, profile?.owed]).toEqual(['2026-12-27 10:00', null])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(unwrap(await reopened.runtime.service.getState())).toMatchObject({
        enabled: true, mailboxes: [{ health: 'ok' }], reports: [{ status: 'ready' }],
      })
      expect(reopened.mailbox.hosts).toHaveLength(0)
      expect(reopened.model.calls).toHaveLength(0)
    } finally {
      await reopened.runtime.prepareToQuit?.()
      reopened.runtime.dispose?.()
    }
  })

  it('does not retry an interrupted scheduled collection after expiry or give its mailbox to another account', async () => {
    system.canEncrypt = false
    const fixture = await openConnected()
    const { runtime, mailbox, model } = fixture
    await fixture.finish()
    mailbox.options.answer = (command) => command === 'UID SEARCH' ? 'silent' : undefined
    await waitForMorningRun(fixture)
    await until(() => expect(mailbox.commands.at(-1)).toContain('UID SEARCH'))
    const visits = mailbox.hosts.length
    fixture.expire()
    await waitForDisk()
    expect(await runtime.service.getState()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    mailbox.options.answer = undefined
    await fixture.switchTo({ ...alice, sessionRevision: 3 })
    runtime.online?.()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(unwrap(await runtime.service.getState())).toMatchObject({ enabled: true, mailboxes: [{ health: 'ok' }] })
    expect(mailbox.hosts).toHaveLength(visits)
    expect(model.calls).toHaveLength(1)
    fixture.expire()
    await fixture.switchTo(bob)
    expect(unwrap(await runtime.service.getState())).toMatchObject({ mailboxes: [], reports: [], enabled: false })
    runtime.dispose?.()
  })

  it('does not send an already dispatched batch again after expiry and a fresh login', async () => {
    const fixture = await openConnected()
    const { runtime, model, mailbox } = fixture
    await fixture.finish()
    model.answer = () => 'hang'
    mailbox.options.mails.push(mailFrom(3, new Date()))
    await waitForMorningRun(fixture)
    await until(() => expect(model.calls).toHaveLength(2))
    fixture.expire()
    await waitForDisk()
    expect(runtime.activeWork?.()).toMatchObject([{ count: 0, mayCost: false }])
    await fixture.switchTo({ ...alice, sessionRevision: 3 })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(unwrap(await runtime.service.getState()).reports[0]).toMatchObject({ status: 'result-unknown' })
    expect(model.calls).toHaveLength(2)
    runtime.dispose?.()
  })

  it('collects the mail every morning again, asked nobody in between, and makes up once what came due in between', async () => {
    const fixture = await openConnected()
    const { runtime, mailbox, model, events } = fixture
    await fixture.finish()
    const visits = mailbox.hosts.length
    await runtime.prepareToQuit?.()
    await fixture.knock()
    await vi.advanceTimersByTimeAsync(2 * 3_600_000)
    await fixture.knock()
    expect(model.calls).toHaveLength(1)
    expect(mailbox.hosts).toHaveLength(visits)
    expect(vi.getTimerCount()).toBe(0)

    mailbox.options.mails.push(mailFrom(3, new Date()))
    events.length = 0
    await runtime.quitAborted?.()
    await until(async () => expect(await runtime.service.getState()).toMatchObject({ ok: true, data: { enabled: true, mailboxes: [{ health: 'ok' }] } }))
    // 页面不用重新打开也会跟上。
    expect(events).toContainEqual(expect.objectContaining({ type: 'state', sessionRevision: alice.sessionRevision }))
    await until(() => expect(model.calls).toHaveLength(2))
    await fixture.finish()
    expect(model.calls[1]!.mails).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(mailbox.hosts).toHaveLength(visits + 1)
    mailbox.options.mails.push(mailFrom(4, new Date()))
    await waitForMorningRun(fixture)
    await until(() => expect(model.calls).toHaveLength(3))
    await fixture.finish()
    expect(mailbox.hosts).toHaveLength(visits + 2)
    runtime.dispose?.()
  })

  it('does not ask the model a second time for the report it stopped', async () => {
    const fixture = await openConnected()
    const { runtime, mailbox, model } = fixture
    await fixture.finish()
    model.answer = () => 'hang'
    mailbox.options.mails.push(mailFrom(3, new Date()))
    await waitForMorningRun(fixture)
    await until(() => expect(model.calls).toHaveLength(2))
    await Promise.all([runtime.prepareToQuit?.(), runtime.prepareToQuit?.()])
    await runtime.quitAborted?.()
    await until(async () => expect(await runtime.service.getState()).toMatchObject({ ok: true, data: { runningReportId: null } }))
    expect(unwrap(await runtime.service.getState()).reports[0]).toMatchObject({ status: 'result-unknown' })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(model.calls).toHaveLength(2)
    runtime.dispose?.()
  })

  it('keeps the mailbox on a computer that cannot encrypt, but only for the same customer', async () => {
    system.canEncrypt = false
    const fixture = await createFixture()
    const { runtime } = fixture
    await fixture.connect()
    await runtime.prepareToQuit?.()
    await runtime.quitAborted?.()
    await until(async () => expect(await runtime.service.getState()).toMatchObject({ ok: true, data: { sessionOnly: true, mailboxes: [{ health: 'ok' }] } }))

    // 没退成的那一刻正在换账号，后来又没换成。
    await runtime.prepareToQuit?.()
    await fixture.beginSwitch()
    await runtime.quitAborted?.()
    expect((await runtime.service.getState()).ok).toBe(false)
    fixture.finishSwitch(alice)
    await until(async () => expect(await runtime.service.getState()).toMatchObject({ ok: true, data: { mailboxes: [{ health: 'ok' }] } }))

    await runtime.prepareToQuit?.()
    await fixture.switchTo(null)
    await runtime.quitAborted?.()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(await runtime.service.getState()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    expect(vi.getTimerCount()).toBe(0)
    await fixture.switchTo(alice)
    expect(unwrap(await runtime.service.getState()).mailboxes).toEqual([])
    runtime.dispose?.()
  })

  it('stops for good when the customer really quits afterwards', async () => {
    const fixture = await openConnected()
    const { runtime, mailbox, model, events } = fixture
    await fixture.finish()
    await runtime.prepareToQuit?.()
    await runtime.quitAborted?.()
    await until(async () => expect((await runtime.service.getState()).ok).toBe(true))
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    await runtime.prepareToQuit?.()
    runtime.dispose?.()
    await waitForDisk()
    events.length = 0
    const visits = mailbox.hosts.length
    await fixture.knock()
    await runtime.quitAborted?.()
    await vi.advanceTimersByTimeAsync(2 * 86_400_000)
    expect((await runtime.service.getState()).ok).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(events).toEqual([])
    expect(mailbox.hosts).toHaveLength(visits)
    expect(model.calls).toHaveLength(1)
  })
})

/** 跟软件里一样，从登记表里拿来，走真的登记、开机和换账号。往外的每一条路都在这里数着。 */
function createRegistered(lease: UiAccountLease | null = alice) {
  const userDataDirectory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mail-')))
  directories.push(userDataDirectory)
  const listGroups = vi.fn(async () => [{ name: 'default' }])
  const prepareGroup = vi.fn(async () => ({ models: ['deepseek-v3', 'claude-sonnet-4-5'] }))
  const completeOnce = vi.fn(async () => { throw new Error('用例里不许问模型') })
  const connect = vi.spyOn(tls, 'connect').mockImplementation(() => { throw new Error('用例里不许连邮箱') })
  const fixture = createDomainFixture({
    definition: mailDomain, create: connected.mail, lease,
    parts: { userDataDirectory, currentBusiness: () => ({ chatCredentials: { listGroups, prepareGroup }, chatService: { completeOnce } }) as never },
  })
  return {
    ...fixture, listGroups,
    /** 问过哪些分组、问过模型、连过邮箱、写过文件：一样都没有才是空的。 */
    traces: () => [...listGroups.mock.calls, ...prepareGroup.mock.calls, ...completeOnce.mock.calls, ...connect.mock.calls, ...fs.readdirSync(userDataDirectory)],
  }
}

/** 真的读盘不归假时钟管，多转几圈等它做完。 */
async function waitForDisk(): Promise<void> {
  for (let round = 0; round < 50; round += 1) await new Promise((resolve) => { setImmediate(resolve) })
}

describe('mail as the app connects it', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('is connected, and nowhere claims to be tried out', () => {
    expect(connected.mail).toBe(createMailDomainRuntime)
    const { sites, platforms } = UI_DOMAIN_CAPABILITY_MATRIX.mail
    expect(new Set([...Object.values(sites), ...Object.values(platforms)])).toEqual(new Set(['unverified']))
  })

  it('does nothing at all for a customer who never set it up: at start, sign-in, another account, or the daily time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 27, 7, 0) })
    const fixture = createRegistered(null)
    await waitForDisk()
    expect(fixture.traces(), 'start').toEqual([])

    fixture.beginSwitch()
    fixture.finishSwitch(alice)
    await waitForDisk()
    expect(fixture.traces(), 'sign-in').toEqual([])

    fixture.beginSwitch()
    fixture.finishSwitch(bob)
    await waitForDisk()
    expect(fixture.traces(), 'another account').toEqual([])

    await vi.advanceTimersByTimeAsync(2 * 86_400_000)
    fixture.host.onResumed()
    fixture.host.onOnline()
    await waitForDisk()
    expect(fixture.traces(), 'daily time').toEqual([])
    expect(fixture.runtimeLog.log.mock.calls.filter(([level]) => level === 'error')).toEqual([])
    fixture.host.dispose()
  })

  it('still does nothing when that customer has a look at the page from the sidebar and connects no mailbox', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date(2026, 11, 27, 7, 0) })
    const fixture = createRegistered(alice)
    /** 点进去就问一次现状，别的什么都不做。先选邮箱，连上了才去问有哪些型号。 */
    async function look(when: string): Promise<void> {
      expect(await fixture.call('getState'), when).toMatchObject({ ok: true, data: { mailboxes: [], enabled: false, aiOptions: [] } })
      await waitForDisk()
      expect(fixture.traces(), when).toEqual([])
    }
    await waitForDisk()
    await look('first look')
    await look('second look')

    // 看过以后放着，到了每天整理的时间、睡醒、网络恢复，也一样。
    await vi.advanceTimersByTimeAsync(2 * 86_400_000)
    fixture.host.onResumed()
    fixture.host.onOnline()
    await waitForDisk()
    expect(fixture.traces(), 'daily time').toEqual([])
    await look('another day')

    fixture.beginSwitch()
    fixture.finishSwitch(bob)
    await waitForDisk()
    await look('another account')
    fixture.host.dispose()
  })

  it('tells the page when it is ready, so that one opened too early does not stay on "sign in"', async () => {
    const fixture = createRegistered(null)
    expect(await fixture.call('getState')).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
    fixture.beginSwitch()
    fixture.finishSwitch(alice)
    await until(() => expect(fixture.events()).toMatchObject([{ type: 'state', sessionRevision: alice.sessionRevision, state: { mailboxes: [] } }]))
    fixture.host.dispose()
  })
})
