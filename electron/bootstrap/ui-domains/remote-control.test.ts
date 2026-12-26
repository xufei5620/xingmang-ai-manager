import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../account-work-gate'
import { createFakeChannel, createFakeChats, other, xiaoming, type FakeChannel } from '../../remote-control/remote-control.test-support'
import { sharedRemoteSystemLock } from '../../remote-control/system-lock'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import type { RemoteControlSnapshot } from '../../ui-bridge/core/remote-control-contract'
import { remoteControlDomain } from '../../ui-bridge/domains/remote-control'
import type { UiBridgeMainWindow, UiBridgeTargetFrame } from '../../ui-bridge/registrar'
import { resolveCodexRemoteAvailability, type CodexRemoteWindowsExecution } from '../codex-remote'
import { createUiDomainsHost } from './host'
import { createRemoteControlRuntime } from './remote-control'

const electron = vi.hoisted(() => ({ start: vi.fn(() => 41), stop: vi.fn(), openExternal: vi.fn(async (_url: string) => undefined) }))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  app: { getVersion: () => '1.0.0' },
  powerSaveBlocker: { start: electron.start, stop: electron.stop },
  shell: { openExternal: electron.openExternal },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, 'utf8').reverse(),
    decryptString: (value: Buffer) => Buffer.from(value).reverse().toString('utf8'),
  },
}))

const channels = vi.hoisted(() => ({ fake: null as FakeChannel | null }))

vi.mock('../../codex-remote-channels', async (importActual) => {
  const actual = await importActual<typeof import('../../codex-remote-channels')>()
  return { createRemoteChannelAdapter: (...args: Parameters<typeof actual.createRemoteChannelAdapter>) => channels.fake?.create() ?? actual.createRemoteChannelAdapter(...args) }
})

const secret = 'SampleSecret123456'
const ordinary: CodexRemoteWindowsExecution = { mode: 'same-user', highIntegrity: false }

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

let userDataDirectory = ''
const disposals: Array<() => void> = []

beforeEach(async () => {
  userDataDirectory = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'xingmang-remote-domain-')))
  vi.clearAllMocks()
})

afterEach(async () => {
  for (const dispose of disposals.splice(0)) dispose()
  channels.fake = null
  // 渠道收尾的几步还在写盘，写完了才删得掉文件夹。
  await fs.promises.rm(userDataDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function createFixture(options: { readonly execution?: CodexRemoteWindowsExecution; readonly fetch?: typeof fetch; readonly classicOn?: boolean; readonly withoutChats?: boolean } = {}) {
  let lease: UiAccountLease | null = xiaoming
  let switching = false
  let featureOff = false
  let classicOn = options.classicOn ?? false
  const featureListeners = new Set<(features: readonly never[]) => void>()
  const chats = createFakeChats(xiaoming)
  const frame: UiBridgeTargetFrame = { url: 'http://127.0.0.1:5173/index.html', detached: false, isDestroyed: () => false, send: vi.fn() }
  const mainWindow: UiBridgeMainWindow = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, getURL: () => frame.url, mainFrame: frame },
  }
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  // 飞书换凭证能成，之后要长连接地址那一步一律不给：用例里不连任何地方。
  const requested: string[] = []
  const answer = options.fetch ?? (async (input: Parameters<typeof fetch>[0]) => {
    requested.push(String(input))
    return String(input).includes('tenant_access_token') ? json({ code: 0, tenant_access_token: 'sample-token', expire: 7200 }) : json({ code: 1, msg: 'no' })
  })
  const host = createUiDomainsHost({
    userDataDirectory, platform: 'win32', runtimeLog,
    accountWork: createAccountWorkGate({
      assertReady() { if (switching) throw new Error('账号正在切换，请稍后重试') },
      revision: () => lease?.sessionRevision ?? 0,
    }),
    accountSessionReady: Promise.resolve(),
    readAccountLease: () => lease,
    mainWindow: () => mainWindow as never,
    showMainWindow: vi.fn(),
    systemService: {} as never,
    accountClient: {} as never,
    hostOptions: {
      codexRemote: {
        hasEnabledChannel: () => classicOn,
        elevationReason: () => resolveCodexRemoteAvailability('win32', options.execution ?? ordinary),
      },
      remoteFeatures: {
        isOff: (feature: string) => featureOff && feature === 'remote-control',
        subscribe(listener: (features: readonly never[]) => void) {
          featureListeners.add(listener)
          return () => { featureListeners.delete(listener) }
        },
      },
    } as never,
    authorizeAccountRequest: vi.fn(),
    billing: {} as never,
    currentBusiness: (() => ({})) as never,
    notify: vi.fn(),
    notifyCustomer: vi.fn(),
    sessionFetch: answer,
    routedRelayFetch: vi.fn(),
    urlPolicy: { rendererRoot: '/repo/dist-panels', devServerUrl: 'http://127.0.0.1:5173/' },
    ipcMain: { handle: (channel, handler) => { handlers.set(channel, handler) }, removeHandler: (channel) => { handlers.delete(channel) } },
    definitions: { remoteControl: remoteControlDomain },
    factories: {
      remoteControl: (environment) => createRemoteControlRuntime({ ...environment, hostedChats: () => (options.withoutChats ? null : { port: () => chats.port }) }),
    },
  })
  disposals.push(() => host.dispose())
  const trusted = { sender: mainWindow.webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  return {
    host, frame, runtimeLog, chats, requested, featureListeners,
    async call<T = RemoteControlSnapshot>(name: string, ...args: unknown[]): Promise<UiResult<T, string>> {
      const result = await handlers.get(`xingmang-ui:remoteControl.${name}`)!(trusted, lease?.sessionRevision ?? null, ...args)
      return result as UiResult<T, string>
    },
    connect() {
      return this.call('connectFeishuManually', { appId: 'cli_sample1234', appSecret: secret })
    },
    async state(): Promise<string> {
      const snapshot = await this.call('getSnapshot')
      return snapshot.ok ? snapshot.data.channels[0].state : snapshot.error.code
    },
    beginSwitch() {
      switching = true
      if (lease) lease = { ...lease, sessionRevision: lease.sessionRevision + 1 }
      chats.changeLease(lease)
      host.beginQuiesce()
    },
    finishSwitch(next: UiAccountLease | null) {
      lease = next
      chats.changeLease(next)
      switching = false
      host.onAccountChanged()
      host.onTransitionSettled()
    },
    turnFeatureOff() {
      featureOff = true
      for (const listener of featureListeners) listener([])
    },
    setClassic(on: boolean) { classicOn = on },
  }
}

describe('remote control in the 1.0 host', () => {
  it('connects, keeps the secret out of everything readable, and stays with the account', async () => {
    const fixture = createFixture()
    expect(await fixture.state()).toBe('not-connected')
    const connected = await fixture.connect()
    expect(connected).toMatchObject({ ok: true, data: { lease: xiaoming, feishuScanAvailable: false, credentialsSessionOnly: false } })
    expect(await fixture.state()).not.toBe('not-connected')
    expect(electron.start).toHaveBeenCalledWith('prevent-app-suspension')
    const said = JSON.stringify([connected, vi.mocked(fixture.frame.send).mock.calls, fixture.runtimeLog.log.mock.calls, fixture.runtimeLog.exception.mock.calls])
    expect(said).not.toContain(secret)
    for (const folder of ['codex-remote', 'remote-control']) {
      for (const name of await fs.promises.readdir(path.join(userDataDirectory, folder))) {
        expect(await fs.promises.readFile(path.join(userDataDirectory, folder, name), 'utf8'), name).not.toContain(secret)
      }
    }
    expect(fixture.requested.every((url) => url.startsWith('https://open.feishu.cn/'))).toBe(true)

    fixture.beginSwitch()
    await fixture.host.quiesced()
    fixture.finishSwitch(other)
    expect(await fixture.state()).toBe('not-connected')
    expect(electron.stop).toHaveBeenCalledWith(41)
  })

  it('writes nothing and tells nobody when the account changes while Feishu is still answering', async () => {
    let answer: (response: Response) => void = () => undefined
    const fixture = createFixture({ fetch: () => new Promise<Response>((resolve) => { answer = resolve }) })
    await fixture.state()
    const connecting = fixture.connect()
    await vi.waitFor(() => expect(fixture.runtimeLog.exception).not.toHaveBeenCalled())
    fixture.beginSwitch()
    await fixture.host.quiesced()
    fixture.finishSwitch(other)
    await fixture.state()
    vi.mocked(fixture.frame.send).mockClear()
    answer(json({ code: 0, tenant_access_token: 'sample-token', expire: 7200 }))
    expect(await connecting).toMatchObject({ ok: false, error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await fixture.state()).toBe('not-connected')
    expect(fixture.frame.send).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(userDataDirectory, 'codex-remote', 'feishu.json'))).toBe(false)
  })

  it('counts the task from the phone, and stops it before the account is switched', async () => {
    const feishu = createFakeChannel('feishu')
    channels.fake = feishu
    const fixture = createFixture()
    await fixture.connect()
    const snapshot = await fixture.call('getSnapshot')
    const code = snapshot.ok ? snapshot.data.channels[0].pairing?.code : null
    if (!code) throw new Error('没有配对码')
    feishu.say(code)
    await vi.waitFor(async () => expect(await fixture.state()).toBe('connected'))
    feishu.say('整理一下会议记录')
    await vi.waitFor(() => expect(fixture.chats.sends).toHaveLength(1))
    expect(fixture.host.activeWork()).toContainEqual({ label: '手机遥控任务', count: 1, mayCost: true })
    fixture.beginSwitch()
    await fixture.host.quiesced()
    expect(fixture.chats.stops).toEqual(['conversation-1'])
    feishu.say('再做一件')
    fixture.finishSwitch(other)
    expect(await fixture.state()).toBe('not-connected')
    expect(fixture.chats.sends).toHaveLength(1)
    expect(fixture.host.activeWork().every(({ count }) => count === 0)).toBe(true)
  })

  it('goes on after a switch that did not go through', async () => {
    const fixture = createFixture()
    await fixture.connect()
    fixture.beginSwitch()
    await fixture.host.quiesced()
    await vi.waitFor(() => expect(sharedRemoteSystemLock.holder()).toBeNull())
    fixture.finishSwitch({ ...xiaoming, sessionRevision: 2 })
    expect(await fixture.call('getSnapshot')).toMatchObject({ ok: true, data: { lease: { userId: xiaoming.userId, sessionRevision: 2 } } })
  })

  it.each<[string, CodexRemoteWindowsExecution, boolean]>([
    ['run as administrator', { mode: 'trusted-only', highIntegrity: true }, false],
    ['not knowing whether it runs as administrator', { mode: 'same-user' }, false],
    ['an ordinary start', ordinary, true],
  ])('decides by the existing rule: %s', async (_name, execution, allowed) => {
    const fixture = createFixture({ execution })
    const snapshot = await fixture.call('getSnapshot')
    expect(snapshot.ok && snapshot.data.unavailableReason === null).toBe(allowed)
    const connected = await fixture.connect()
    expect(connected.ok).toBe(allowed)
    if (!allowed) expect(fixture.requested).toHaveLength(0)
  })

  it('closes at once when the feature is switched off', async () => {
    const fixture = createFixture()
    await fixture.connect()
    fixture.turnFeatureOff()
    await vi.waitFor(async () => expect(await fixture.state()).toBe('off'))
    expect(await fixture.call('setEnabled', { channel: 'feishu', enabled: true })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
  })

  it('stays closed while the classic remote control is on', async () => {
    const fixture = createFixture()
    fixture.setClassic(true)
    expect(await fixture.connect()).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(fixture.requested).toHaveLength(0)
    expect(sharedRemoteSystemLock.holder()).toBeNull()
  })

  it('does not start by itself while the classic remote control is on', async () => {
    const first = createFixture()
    channels.fake = createFakeChannel('feishu')
    const connected = await first.connect()
    const code = connected.ok ? connected.data.channels[0].pairing?.code ?? '' : ''
    channels.fake.say(code)
    await vi.waitFor(async () => expect(await first.state()).toBe('connected'))
    expect((await first.call('updatePreferences', { autoStart: true })).ok).toBe(true)
    first.host.dispose()
    await vi.waitFor(() => expect(sharedRemoteSystemLock.holder()).toBeNull())

    channels.fake = createFakeChannel('feishu')
    const besideClassic = createFixture({ classicOn: true })
    expect(await besideClassic.state()).toBe('off')
    expect(channels.fake.starts).toBe(0)
    besideClassic.host.dispose()

    const alone = createFixture()
    await vi.waitFor(async () => expect(await alone.state()).toBe('connected'))
    expect(channels.fake.starts).toBe(1)
  })

  it('opens only the fixed Feishu address', async () => {
    const fixture = createFixture()
    expect(await fixture.call('openFeishuConsole')).toEqual({ ok: true, data: { opened: true } })
    expect(electron.openExternal).toHaveBeenCalledExactlyOnceWith('https://open.feishu.cn/app')
    expect(await fixture.call('openFeishuConsole', { url: 'https://example.com' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(electron.openExternal).toHaveBeenCalledOnce()
  })

  it('leaves no timer, listener or sleep blocker behind', async () => {
    const before = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
    const fixture = createFixture()
    await fixture.connect()
    expect(fixture.chats.listenerCount()).toBe(1)
    fixture.host.dispose()
    await vi.waitFor(() => {
      expect(process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length).toBeLessThanOrEqual(before + 1)
      expect(sharedRemoteSystemLock.holder()).toBeNull()
    }, { timeout: 5000 })
    expect(fixture.chats.listenerCount()).toBe(0)
    expect(fixture.featureListeners.size).toBe(0)
    expect(electron.stop).toHaveBeenCalledWith(41)
  })
})
