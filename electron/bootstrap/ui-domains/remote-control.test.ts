import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../account-work-gate'
import { resolveRemoteControlMode, type RemoteControlMode } from '../../remote-control/offered'
import { countRealTimers, createFakeChannel, createFakeChats, other, xiaoming, type FakeChannel } from '../../remote-control/remote-control.test-support'
import { sharedRemoteSystemLock } from '../../remote-control/system-lock'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import type { RemoteControlSnapshot } from '../../ui-bridge/core/remote-control-contract'
import { uiDomainListChannel } from '../../ui-bridge/domains/define'
import { remoteControlDomain } from '../../ui-bridge/domains/remote-control'
import type { UiBridgeMainWindow, UiBridgeTargetFrame } from '../../ui-bridge/registrar'
import { until } from '../../until.test-support'
import { createCodexRemote, resolveCodexRemoteAvailability, type CodexRemoteWindowsExecution } from '../codex-remote'
import { readMainWiringSource } from '../main-source.test-support'
import { createUiDomainsHost } from './host'
import { createRemoteControlRuntime } from './remote-control'
import { createSettingsRuntime } from './settings'
import type { UiDomainEnvironment } from './types'
import { resolveUnattendedParts } from './unattended'

const electron = vi.hoisted(() => ({ isPackaged: false, start: vi.fn(() => 41), stop: vi.fn(), openExternal: vi.fn(async (_url: string) => undefined), brokered: vi.fn(async (_url: string) => undefined) }))

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  app: { getVersion: () => '1.0.0', get isPackaged() { return electron.isPackaged } },
  powerSaveBlocker: { start: electron.start, stop: electron.stop },
  shell: { openExternal: electron.openExternal, openPath: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, 'utf8').reverse(),
    decryptString: (value: Buffer) => Buffer.from(value).reverse().toString('utf8'),
  },
}))

// 交给资源管理器的那条路在用例里不真的打开，只记下来；直接开的走假的 shell。
vi.mock('../../system-shell', async (importActual) => {
  const { createExternalShellLauncher } = await importActual<typeof import('../../system-shell')>()
  return {
    createExternalShellLauncher: (options: { platform?: NodeJS.Platform } = {}) => (options.platform
      ? createExternalShellLauncher(options) : { openPath: vi.fn(), openExternal: electron.brokered }),
  }
})

const channels = vi.hoisted(() => ({ fake: null as FakeChannel | null }))

vi.mock('../../codex-remote-channels', async (importActual) => {
  const actual = await importActual<typeof import('../../codex-remote-channels')>()
  return { createRemoteChannelAdapter: (...args: Parameters<typeof actual.createRemoteChannelAdapter>) => channels.fake?.create() ?? actual.createRemoteChannelAdapter(...args) }
})

vi.mock('../../codex-extensions', async (importActual) => ({
  ...await importActual<typeof import('../../codex-extensions')>(),
  isCodexCliInstalled: async () => true,
}))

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
  electron.isPackaged = false
  vi.stubEnv('XINGMANG_REMOTE_CONTROL_PREVIEW', '1')
})

afterEach(async () => {
  for (const dispose of disposals.splice(0)) dispose()
  channels.fake = null
  vi.unstubAllEnvs()
  // 渠道收尾的几步还在写盘，写完了才删得掉文件夹。
  await fs.promises.rm(userDataDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function createFixture(options: { readonly execution?: CodexRemoteWindowsExecution; readonly fetch?: typeof fetch; readonly classicOn?: boolean; readonly classic?: { hasEnabledChannel(): boolean }; readonly withoutChats?: boolean; readonly withoutClassic?: boolean; readonly allowlist?: readonly string[]; onEnvironment?(environment: UiDomainEnvironment): void } = {}) {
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
    nativeChat: null,
    resolveConversationWorkspace: undefined,
    whenChatReady: async () => undefined,
    launch: { currentVersion: '1.0.0', hadPriorRun: false, installedRelease: { justUpdated: false, previousVersion: null, notes: null } },
    accountClient: {} as never,
    hostOptions: {
      externalUrlAllowlist: options.allowlist ?? ['https://open.feishu.cn/app'],
      codexRemote: options.withoutClassic ? undefined : {
        hasEnabledChannel: () => options.classic?.hasEnabledChannel() ?? classicOn,
        elevationReason: () => resolveCodexRemoteAvailability('win32', options.execution ?? ordinary),
      },
    } as never,
    remoteFeatures: {
      isOff: (feature: string) => featureOff && feature === 'remote-control',
      assertOn: () => undefined,
      subscribe(listener: (features: readonly never[]) => void) {
        featureListeners.add(listener)
        return () => { featureListeners.delete(listener) }
      },
    },
    support: {} as never,
    hostedChats: () => (options.withoutChats ? null : { port: () => chats.port } as never),
    unattendedModel: () => null,
    windowsExecution: options.execution ?? ordinary,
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
      remoteControl(environment) {
        options.onEnvironment?.(environment)
        return createRemoteControlRuntime(environment)
      },
    },
  })
  disposals.push(() => host.dispose())
  const trusted = { sender: mainWindow.webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent
  return {
    host, frame, runtimeLog, chats, requested, featureListeners,
    /** 界面照这份名单出入口。 */
    offered: () => handlers.get(uiDomainListChannel)!(trusted),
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
    expect(await fixture.offered()).toEqual({ ok: true, data: { ready: ['remoteControl'], failed: [] } })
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
    await until(() => expect(fixture.runtimeLog.exception).not.toHaveBeenCalled())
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
    await until(async () => expect(await fixture.state()).toBe('connected'))
    feishu.say('整理一下会议记录')
    await until(() => expect(fixture.chats.sends).toHaveLength(1))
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
    await until(() => expect(sharedRemoteSystemLock.holder()).toBeNull())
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
    await until(async () => expect(await fixture.state()).toBe('off'))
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
    await until(async () => expect(await first.state()).toBe('connected'))
    expect((await first.call('updatePreferences', { autoStart: true })).ok).toBe(true)
    first.host.dispose()
    await until(() => expect(sharedRemoteSystemLock.holder()).toBeNull())

    channels.fake = createFakeChannel('feishu')
    const besideClassic = createFixture({ classicOn: true })
    expect(await besideClassic.state()).toBe('off')
    expect(channels.fake.starts).toBe(0)
    besideClassic.host.dispose()

    const alone = createFixture()
    await until(async () => expect(await alone.state()).toBe('connected'))
    expect(channels.fake.starts).toBe(1)
  })

  it('waits behind whatever else runs unattended, on the same counter', async () => {
    const feishu = createFakeChannel('feishu')
    channels.fake = feishu
    let environment: UiDomainEnvironment | null = null
    const fixture = createFixture({ onEnvironment: (given) => { environment = given } })
    if (!environment) throw new Error('没有建起来')
    const connected = await fixture.connect()
    feishu.say(connected.ok ? connected.data.channels[0].pairing?.code ?? '' : '')
    await until(async () => expect(await fixture.state()).toBe('connected'))
    // 相当于自动任务、邮件、机器人这一分钟里已经用满了。
    await resolveUnattendedParts(environment).limiter.acquire({ units: 12 })
    feishu.say('整理一下会议记录')
    await until(() => expect(feishu.said().at(-1)).toBe('一分钟内发送较多，正在排队，稍后会自动开始。'))
    expect(fixture.chats.sends).toHaveLength(0)
    feishu.say('停止')
    await until(() => expect(fixture.host.activeWork().every(({ count }) => count === 0)).toBe(true))
  })

  it('is not there at all without the conversation service', async () => {
    const fixture = createFixture({ withoutChats: true })
    expect(await fixture.call('getSnapshot')).toMatchObject({ ok: false })
    expect(fixture.featureListeners.size).toBe(0)
  })

  it('says goodbye when quitting, and comes back once it is known that the app did not quit after all', async () => {
    const feishu = createFakeChannel('feishu')
    channels.fake = feishu
    const fixture = createFixture()
    const connected = await fixture.connect()
    feishu.say(connected.ok ? connected.data.channels[0].pairing?.code ?? '' : '')
    await until(async () => expect(await fixture.state()).toBe('connected'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const quitting = fixture.host.prepareToQuit()
      await until(() => expect(feishu.said().at(-1)).toBe('电脑上的星芒已退出，遥控已停止。'))
      await quitting
      expect(feishu.isRunning()).toBe(false)
      // 安装程序最多等 20 秒才有结果。这段时间里重新登录了也不连，手机上说什么都不算。
      fixture.beginSwitch()
      fixture.finishSwitch({ ...xiaoming, sessionRevision: 9 })
      await vi.advanceTimersByTimeAsync(19_000)
      expect(await fixture.state()).toBe('UNAUTHENTICATED')
      expect(feishu.starts).toBe(1)
      feishu.say('帮我看看今天的邮件')
      await vi.advanceTimersByTimeAsync(0)
      expect(fixture.chats.turns).toHaveLength(0)
      fixture.host.resumeAfterAbortedQuit(async () => undefined)
      await until(() => expect(feishu.said().at(-1)).toBe('遥控已开启，现在可以发送消息。'))
      expect(feishu.starts).toBe(2)
      // 真退出了就不再接回来。
      await fixture.host.prepareToQuit()
      fixture.host.dispose()
      fixture.host.resumeAfterAbortedQuit(async () => undefined)
      await until(() => expect(vi.getTimerCount()).toBe(0))
      expect(feishu.starts).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens nothing by itself after the customer signed out while the installer was being waited for', async () => {
    const feishu = createFakeChannel('feishu')
    channels.fake = feishu
    const fixture = createFixture()
    const connected = await fixture.connect()
    feishu.say(connected.ok ? connected.data.channels[0].pairing?.code ?? '' : '')
    await until(async () => expect(await fixture.state()).toBe('connected'))
    await fixture.host.prepareToQuit()
    fixture.beginSwitch()
    await fixture.host.quiesced()
    fixture.finishSwitch(null)
    fixture.host.resumeAfterAbortedQuit(async () => undefined)
    await until(async () => expect(await fixture.state()).toBe('UNAUTHENTICATED'))
    // 退出过登录，回来的哪怕是同一个人，也从关着开始，跟平时一样。
    fixture.beginSwitch()
    await fixture.host.quiesced()
    fixture.finishSwitch({ ...xiaoming, sessionRevision: 9 })
    await until(async () => expect(await fixture.state()).not.toBe('UNAUTHENTICATED'))
    expect(feishu.isRunning()).toBe(false)
    expect(feishu.starts).toBe(1)
  })

  it.each<[string, Parameters<typeof createFixture>[0], 'directly' | 'through the shell of the customer']>([
    ['an ordinary start', {}, 'directly'],
    ['run as administrator', { execution: { mode: 'trusted-only', highIntegrity: true } }, 'through the shell of the customer'],
    ['not knowing whether it runs as administrator', { execution: { mode: 'same-user' } }, 'through the shell of the customer'],
    ['nobody to ask', { withoutClassic: true }, 'through the shell of the customer'],
  ])('opens the Feishu page without passing on administrator rights: %s', async (_name, options, how) => {
    const fixture = createFixture(options)
    expect(await fixture.call('openFeishuConsole')).toEqual({ ok: true, data: { opened: true } })
    const [used, unused] = how === 'directly' ? [electron.openExternal, electron.brokered] : [electron.brokered, electron.openExternal]
    expect(used).toHaveBeenCalledExactlyOnceWith('https://open.feishu.cn/app')
    expect(unused).not.toHaveBeenCalled()
  })

  it.each([[[]], [['https://open.feishu.cn/']], [['https://open.feishu.cn/app/other']]])('opens nothing that is not on the list exactly as it is: %j', async (allowlist) => {
    const fixture = createFixture({ allowlist })
    expect(await fixture.call('openFeishuConsole')).toEqual({ ok: true, data: { opened: false } })
    expect(electron.openExternal).not.toHaveBeenCalled()
    expect(electron.brokered).not.toHaveBeenCalled()
  })

  it('opens only the fixed Feishu address', async () => {
    const fixture = createFixture()
    expect(await fixture.call('openFeishuConsole')).toEqual({ ok: true, data: { opened: true } })
    expect(electron.openExternal).toHaveBeenCalledExactlyOnceWith('https://open.feishu.cn/app')
    expect(await fixture.call('openFeishuConsole', { url: 'https://example.com' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(electron.openExternal).toHaveBeenCalledOnce()
  })

  it('leaves no timer, listener or sleep blocker behind', async () => {
    const before = countRealTimers()
    const fixture = createFixture()
    await fixture.connect()
    expect(fixture.chats.listenerCount()).toBe(1)
    fixture.host.dispose()
    await until(() => {
      expect(countRealTimers()).toBeLessThanOrEqual(before)
      expect(sharedRemoteSystemLock.holder()).toBeNull()
    })
    expect(fixture.chats.listenerCount()).toBe(0)
    expect(fixture.featureListeners.size).toBe(0)
    expect(electron.stop).toHaveBeenCalledWith(41)
  })
})

describe('the classic remote control and the 1.0 one', () => {
  const phonePlace = '当前使用的是新界面，请在新界面的「手机遥控」中开启。'

  function classicRemote(mode: RemoteControlMode) {
    const classic = createCodexRemote({
      managerDataDirectory: userDataDirectory,
      runtimeLog: { log: vi.fn() } as never,
      fetch: vi.fn(),
      appVersion: '1.0.0',
      homeDirectory: os.homedir(),
      codexEnv: {},
      providerRoots: { userHome: userDataDirectory, codexHome: path.join(userDataDirectory, 'codex') },
      windowsExecution: ordinary,
      enqueueLaunch: (launch) => launch(),
      onStateChanged: () => undefined,
      platform: 'win32',
      mode,
    })
    disposals.push(() => classic.dispose())
    return classic
  }

  /** 两套用的是同一份登录、同一个配对过的人：先在 1.0 里连好配好，再都关掉。 */
  async function pairedBefore(): Promise<void> {
    const feishu = createFakeChannel('feishu')
    channels.fake = feishu
    const first = createFixture()
    const connected = await first.connect()
    feishu.say(connected.ok ? connected.data.channels[0].pairing?.code ?? '' : '')
    await until(async () => expect(await first.state()).toBe('connected'))
    expect((await first.call('updatePreferences', { autoStart: true })).ok).toBe(true)
    first.host.dispose()
    await until(() => expect(sharedRemoteSystemLock.holder()).toBeNull())
    const workspace = path.join(userDataDirectory, 'project')
    await fs.promises.mkdir(workspace)
    const settings = classicRemote('classic')
    await settings.addWorkspace(workspace)
    await settings.setAutoStart(true)
    settings.dispose()
    channels.fake = createFakeChannel('feishu')
  }

  it('keeps the classic one out while the 1.0 one is on, then lets it in', async () => {
    await pairedBefore()
    const classic = classicRemote('classic')
    const current = createFixture({ classic })
    expect(await current.call('setEnabled', { channel: 'feishu', enabled: true })).toMatchObject({ ok: true })
    await expect(classic.setChannelEnabled('feishu', true)).rejects.toThrow('新界面的手机遥控正开着，请先在那里关闭。')
    await classic.startOnLaunch()
    expect(classic.hasEnabledChannel()).toBe(false)
    expect(channels.fake?.starts).toBe(1)
    expect(await current.call('setEnabled', { channel: 'feishu', enabled: false })).toMatchObject({ ok: true })
    await classic.setChannelEnabled('feishu', true)
    expect(classic.hasEnabledChannel()).toBe(true)
    expect(channels.fake?.starts).toBe(2)
  })

  it('keeps the 1.0 one out while the classic one is on, then lets it in', async () => {
    await pairedBefore()
    const classic = classicRemote('classic')
    const current = createFixture({ classic })
    await classic.setChannelEnabled('feishu', true)
    expect(await current.call('setEnabled', { channel: 'feishu', enabled: true })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    expect(channels.fake?.starts).toBe(1)
    await classic.setChannelEnabled('feishu', false)
    expect(await current.call('setEnabled', { channel: 'feishu', enabled: true })).toMatchObject({ ok: true })
    expect(channels.fake?.starts).toBe(2)
  })

  it('never opens both when they are switched on in the same moment', async () => {
    await pairedBefore()
    const classic = classicRemote('classic')
    const current = createFixture({ classic })
    await current.state()
    const [older, newer] = await Promise.all([
      classic.setChannelEnabled('feishu', true).then(() => true, () => false),
      current.call('setEnabled', { channel: 'feishu', enabled: true }).then(({ ok }) => ok),
    ])
    expect([older, newer].filter(Boolean)).toHaveLength(1)
    expect(channels.fake?.starts).toBe(1)
  })

  it('leaves the classic one shut in the new interface and says where to go', async () => {
    await pairedBefore()
    const classic = classicRemote('current')
    await classic.startOnLaunch()
    expect(classic.hasEnabledChannel()).toBe(false)
    await expect(classic.setChannelEnabled('feishu', true)).rejects.toThrow(phonePlace)
    expect(await classic.snapshot()).toMatchObject({ available: false, unavailableReason: phonePlace, autoStart: true })
    // 托盘那一行走的是同一条路。
    expect(await classic.enableReadyChannels()).toEqual({ opened: [], failure: phonePlace })
    expect(channels.fake?.starts).toBe(0)
    // 新的那套只问是不是管理员身份，不会被经典这句挡住。
    expect(classic.elevationReason()).toBeNull()
  })

  it('switches the 1.0 one off from the tray', async () => {
    await pairedBefore()
    const current = createFixture()
    expect(await current.call('setEnabled', { channel: 'feishu', enabled: true })).toMatchObject({ ok: true })
    await until(async () => expect(await current.state()).toBe('connected'))
    await sharedRemoteSystemLock.turnOff()
    expect(await current.state()).toBe('off')
    expect(sharedRemoteSystemLock.holder()).toBeNull()
    expect(channels.fake?.said().at(-1)).toBe('遥控已在电脑上关闭。')
  })

  function settingsWith(codexRemote: ReturnType<typeof classicRemote>) {
    const settings = createSettingsRuntime({
      systemService: { readStoredConfig: () => ({ version: 2, crashReportingNoticeShown: true }) },
      hostOptions: { codexRemote },
    } as unknown as UiDomainEnvironment, {
      platformService: () => null, homeDirectory: userDataDirectory, chooseDirectory: async () => null,
    })
    disposals.push(() => settings.dispose?.())
    return settings.messages!
  }

  it('keeps one unread pause notice until acknowledged without changing either original file', async () => {
    await pairedBefore()
    electron.isPackaged = true
    const originalFiles = () => Promise.all(['settings.json', 'credential-feishu.bin'].map((file) =>
      fs.promises.readFile(path.join(userDataDirectory, 'codex-remote', file))))
    const before = await originalFiles()
    const reopen = () => settingsWith(classicRemote(resolveRemoteControlMode('1.0', electron.isPackaged)))
    const first = reopen()
    const messages = await first.read()
    expect(messages).toEqual([{
      key: 'remote-paused', category: 'announcement', title: '手机遥控在这个版本暂时不可用',
      detail: '原来的绑定都还在', read: false, at: null, target: { kind: 'notice' },
    }])
    await first.markRead!(['restart:123'])
    expect(await first.read()).toEqual(messages)
    const next = reopen()
    expect(await next.read()).toEqual(messages)
    await next.markRead!(['remote-paused'])
    expect(await next.read()).toEqual([])
    expect(await reopen().read()).toEqual([])
    expect(await originalFiles()).toEqual(before)
    expect(channels.fake?.starts).toBe(0)
  })

  it('leaves a manual setup alone and never posts the pause notice in a working mode', async () => {
    await pairedBefore()
    for (const mode of ['classic', 'current'] as const) {
      expect(await settingsWith(classicRemote(mode)).read()).toEqual([])
    }
    const previous = classicRemote('classic')
    await previous.setAutoStart(false)
    previous.dispose()
    const classic = classicRemote('paused')
    await classic.startOnLaunch()
    expect(await settingsWith(classic).read()).toEqual([])
    await expect(classic.setChannelEnabled('feishu', true)).rejects.toThrow('手机遥控在这个版本暂时不可用')
    expect(channels.fake?.starts).toBe(0)
  })

  // 两边都配对过、开过自动打开。安装版没有管理入口，只有源码运行仍能从经典那套连。
  it.each<[string, boolean, string]>([
    ['the installed app', true, ''], ['the installed app with a preview flag', true, '1'],
    ['a run from source that did not ask for it', false, ''],
  ])('offers no new remote and keeps the classic one off in packaged 1.0: %s', async (_name, isPackaged, preview) => {
    await pairedBefore()
    electron.isPackaged = isPackaged
    vi.stubEnv('XINGMANG_REMOTE_CONTROL_PREVIEW', preview)
    vi.clearAllMocks()
    const classic = classicRemote(resolveRemoteControlMode('1.0', isPackaged))
    const current = createFixture({ classic })
    expect(await current.offered()).toEqual({ ok: true, data: { ready: [], failed: [] } })
    for (const result of [await current.call('getSnapshot'), await current.connect(), await current.call('setEnabled', { channel: 'feishu', enabled: true })]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    }
    current.finishSwitch(other)
    current.finishSwitch(xiaoming)
    current.host.onResumed()
    current.host.onOnline()
    expect(current.host.activeWork()).toEqual([])
    await current.host.prepareToQuit()
    expect(current.requested).toEqual([])
    expect(channels.fake?.starts).toBe(0)
    expect(sharedRemoteSystemLock.holder()).toBeNull()
    expect(electron.start).not.toHaveBeenCalled()
    expect([current.chats.listenerCount(), current.featureListeners.size]).toEqual([0, 0])
    await classic.startOnLaunch()
    if (isPackaged) {
      expect(classic.hasEnabledChannel()).toBe(false)
      await classic.resetCodexSession('config-changed')
      await classic.applyAvailability()
      await classic.startOnLaunch()
      expect(await classic.enableReadyChannels()).toMatchObject({ opened: [], failure: '手机遥控在这个版本暂时不可用' })
      expect(channels.fake?.starts).toBe(0)
      expect(await classic.snapshot()).toMatchObject({
        available: false, autoStart: true, channels: { feishu: { hasCredential: true, boundPeer: expect.any(Object) } },
      })
      return
    }
    expect(classic.hasEnabledChannel()).toBe(true)
    expect(channels.fake?.starts).toBe(1)
  })

  // 登记了却没接 main.ts 那几行，新界面里两套会各连各的，手机上的一句话做两遍、扣两次费。
  it('is registered together with the lines main.ts needs', async () => {
    const registry = await fs.promises.readFile(path.join(__dirname, 'registry.ts'), 'utf8')
    expect(registry).toContain("export { createRemoteControlRuntime as remoteControl } from './remote-control'")
    const main = readMainWiringSource()
    expect(main).toContain('const remoteMode = resolveRemoteControlMode(uiShell.activeUi, app.isPackaged)')
    expect(main).toContain('mode: remoteMode,')
    expect(main).toMatch(/if \(remoteMode === 'classic'\) \{\s+void codexRemote\.snapshot\(\).*\s+void codexRemote\.startOnLaunch\(\)/)
    expect(main).toContain('...resolveRemoteTrayState(remoteMode,')
    expect(main).toContain('sharedRemoteSystemLock.turnOff()')
    expect(main).toContain('sharedRemoteSystemLock.subscribe(')
  })
})
