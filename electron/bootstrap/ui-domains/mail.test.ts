import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeMailbox } from '../../mail/mailbox-server.test-support'
import { createFakeModel, credential, digestAnswer, mailFrom, unwrap } from '../../mail/mail-service.test-support'
import { RemoteFeatureOffError } from '../../remote-features'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { MailEvent } from '../../ui-bridge/core/mail-contract'
import { createMailDomainRuntime, createMailRuntime, describeReminder } from './mail'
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

async function createFixture() {
  const userDataDirectory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-mail-')))
  directories.push(userDataDirectory)
  let lease: UiAccountLease | null = alice
  let isOff = false
  const mailbox = createFakeMailbox({ credential, mails: [mailFrom(1, new Date(Date.now() - 3_600_000)), mailFrom(2, new Date(Date.now() - 7_200_000))] })
  const model = createFakeModel()
  const log = vi.fn()
  const notifyCustomer = vi.fn(() => 'requested' as const)
  const openExternal = vi.fn(async () => undefined)
  const runtime = createMailRuntime({
    userDataDirectory,
    runtimeLog: { log, exception: vi.fn() },
    accountSessionReady: Promise.resolve(),
    captureAccount: () => (lease ? { lease, isCurrent: () => true } : null),
    notifyCustomer,
    hostOptions: {
      externalShell: { openExternal, openPath: vi.fn() },
      remoteFeatures: { assertOn(_feature, message) { if (isOff) throw new RemoteFeatureOffError(message); return undefined } },
    },
  }, { model, limiter: { acquire: async () => undefined }, openSocket: mailbox.openSocket })
  const events: MailEvent[] = []
  runtime.service.subscribe((event) => { events.push(event) })
  await vi.waitFor(async () => expect((await runtime.service.getState()).ok).toBe(true))
  return {
    runtime, mailbox, model, log, notifyCustomer, openExternal, events, userDataDirectory,
    switchOff() { isOff = true },
    connect: async () => unwrap(await runtime.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential })),
    async switchTo(next: UiAccountLease | null) {
      await runtime.quiesce?.()
      const previous = lease
      lease = next
      runtime.accountChanged?.({ lease: next, previous, userChanged: true })
      runtime.transitionSettled?.()
      if (next) await vi.waitFor(async () => expect((await runtime.service.getState()).ok).toBe(true))
    },
    renew(next: UiAccountLease) {
      const previous = lease
      lease = next
      runtime.accountChanged?.({ lease: next, previous, userChanged: false })
    },
    async finish() {
      await vi.waitFor(() => expect(runtime.activeWork?.()).toEqual([{ label: '每日邮件', count: 0, mayCost: false }]), { timeout: 5_000 })
    },
  }
}

afterEach(async () => {
  system.canEncrypt = true
  for (const directory of directories.splice(0)) await fs.promises.rm(directory, { recursive: true, force: true })
})

describe('mail runtime', () => {
  it('sorts the mail out, keeps it over a restart and writes nothing readable to disk or log', async () => {
    const fixture = await createFixture()
    const { service } = fixture.runtime
    await fixture.connect()
    unwrap(await service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    expect(fixture.runtime.activeWork?.()).toMatchObject([{ label: '每日邮件', count: 1 }])
    await fixture.finish()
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
      userDataDirectory, runtimeLog: { log: vi.fn(), exception: vi.fn() }, accountSessionReady: Promise.resolve(), notifyCustomer, hostOptions: {},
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
    await vi.waitFor(async () => expect((await runtime.service.getState()).ok).toBe(true))
    unwrap(await runtime.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential }))
    expect(unwrap(await runtime.service.getState()).aiOptions.filter(({ available }) => available).map(({ family }) => family)).toEqual(['deepseek', 'claude'])
    unwrap(await runtime.service.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    await vi.waitFor(async () => expect(unwrap(await runtime.service.getState()).reports).toMatchObject([{ status: 'ready', pendingReplyCount: 1 }]))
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
    await vi.waitFor(() => expect(fixture.model.calls).toHaveLength(1))
    expect(fixture.runtime.activeWork?.()).toEqual([{ label: '每日邮件', count: 1, mayCost: true }])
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
    expect(await fixture.runtime.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential })).toMatchObject({ ok: false, error: { code: 'FEATURE_OFF', customerMessage: '每日邮件已暂时停用，修复后将自动恢复。' } })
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
    await vi.waitFor(async () => expect((await fixture.runtime.service.getState()).ok).toBe(false))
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
