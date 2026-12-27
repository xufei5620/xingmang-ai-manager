import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../../account-work-gate'
import type { FirstRunProvider } from '../../first-run/default-tool'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { FirstRunDomainEvent, FirstRunSnapshot } from '../../ui-bridge/core/first-run-contract'
import { firstRunDomain } from '../../ui-bridge/domains/first-run'
import { createFirstRunChatPorts, createFirstRunRuntime, createRegisteredFirstRunRuntime, type FirstRunPorts } from './first-run'
import { resolveSharedElevatedInstallPrompt } from '../elevated-install-prompt'
import { createUiDomainsHost } from './host'

const showMessageBox = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({ dialog: { showMessageBox }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: { openPath: vi.fn(), showItemInFolder: vi.fn() } }))

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createFixture(platform: NodeJS.Platform = 'linux', windowsExecutionMode: 'trusted-only' | 'same-user' = 'same-user') {
  const userDataDirectory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-first-run-'))
  directories.push(userDataDirectory)
  const world = {
    lease: { siteId: 'xm', userId: 7, sessionRevision: 1 } as UiAccountLease | null,
    ready: false,
    sent: [] as string[],
    events: [] as FirstRunDomainEvent[],
    toolListeners: new Set<() => void>(),
    installs: [] as Array<{ stop: ReturnType<typeof vi.fn>; finish(): void }>,
  }
  const frame = {
    url: 'http://127.0.0.1:5173/index.html', detached: false, isDestroyed: () => false,
    send: vi.fn((channel: string, event: FirstRunDomainEvent) => { if (channel === 'xingmang-ui:firstRun.event') world.events.push(event) }),
  }
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, getURL: () => frame.url, mainFrame: frame } }
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()
  let cancelCurrent = vi.fn()
  const systemService = {
    windowsExecutionMode,
    harnessRuntime: { inspect: async () => ({ installedVersion: null, nodeVersion: 'v24.22.3', ready: false }), install: vi.fn() },
    installCli: () => new Promise<void>((resolve, reject) => {
      cancelCurrent = vi.fn(() => reject(new Error('安装已取消')))
      world.installs.push({ stop: cancelCurrent, finish: () => { world.ready = true; resolve() } })
    }),
    cancelCliInstall: () => cancelCurrent(),
  }
  const ports: FirstRunPorts = {
    chat: {
      listProviders: async () => [{
        id: 'codex', displayName: 'Codex', homepageFeatured: true, availability: world.ready ? 'ready' : 'not-installed',
        billingSource: { activeSource: 'xingmang-account' },
      }] satisfies FirstRunProvider[],
      getProviderHistory: async () => ({ chosen: null, newest: null }),
      whenReady: async () => undefined,
      saveDefaultProvider: async () => undefined,
      createConversation: async () => ({ ok: true, data: { conversationId: 'chat-1' } }),
      submitTurn: async (input) => {
        world.sent.push(input.clientRequestId)
        return { outcome: 'accepted', turnId: 'turn-1' }
      },
    },
    whenToolReady: async () => ({ status: 'ready' }),
    subscribeToolsChanged(listener) {
      world.toolListeners.add(listener)
      return () => world.toolListeners.delete(listener)
    },
  }
  const host = createUiDomainsHost({
    userDataDirectory, platform, runtimeLog: { log: vi.fn(), exception: vi.fn() },
    accountWork: createAccountWorkGate({ assertReady: () => undefined, revision: () => world.lease?.sessionRevision ?? 0 }),
    accountSessionReady: Promise.resolve(), readAccountLease: () => world.lease,
    mainWindow: () => window as never, showMainWindow: vi.fn(), systemService: systemService as never,
    accountClient: {} as never, billing: {} as never, currentBusiness: (() => ({})) as never, notify: vi.fn(),
    hostedChats: () => null, support: {} as never, unattendedModel: () => null, windowsExecution: { mode: 'same-user' } as never,
    remoteFeatures: { isOff: () => false, assertOn: () => undefined, subscribe: () => () => undefined } as never,
    launch: { hadPriorRun: false, currentVersion: '1.0.0', installedRelease: { justUpdated: true, previousVersion: '0.2.27' } as never }, nativeChat: null, whenChatReady: async () => undefined,
    hostOptions: {} as never, authorizeAccountRequest: vi.fn() as never, notifyCustomer: vi.fn(),
    sessionFetch: vi.fn(), routedRelayFetch: vi.fn(),
    urlPolicy: { rendererRoot: '/repo/dist-panels', devServerUrl: 'http://127.0.0.1:5173/' },
    ipcMain: { handle: (channel, handler) => { handlers.set(channel, handler) }, removeHandler: (channel) => { handlers.delete(channel) } },
    definitions: { firstRun: firstRunDomain },
    factories: { firstRun: (environment: Parameters<typeof createFirstRunRuntime>[0]) => createFirstRunRuntime(environment, ports) } as never,
  })
  async function call(name: string, ...input: unknown[]) {
    const event = { sender: window.webContents, senderFrame: frame } as unknown as IpcMainInvokeEvent
    return await handlers.get(`xingmang-ui:firstRun.${name}`)!(event, world.lease?.sessionRevision ?? null, ...input) as { ok: boolean; data: never; error?: { code: string } }
  }
  async function state(): Promise<FirstRunSnapshot> {
    const result = await call('getState')
    if (!result.ok) throw new Error(result.error?.code)
    return result.data
  }
  /** 升级提示记录先写完再收尾，不然删临时目录时它还在写。 */
  async function close(): Promise<void> {
    await host.prepareToQuit()
    host.dispose()
  }
  return { world, host, systemService, call, state, close }
}

describe('first run runtime', () => {
  it('keeps the waiting message through a failed account switch and sends it once', async () => {
    const { world, host, call, state, close } = createFixture()
    await state()
    await vi.waitFor(() => expect(world.installs).toHaveLength(1))
    expect(await call('enqueuePendingSend', { text: '你好', modelId: 'm', permissionMode: 'ask' })).toMatchObject({ ok: true })
    // 只有那条没发的；正在装的由安装队列那一问管。
    expect(host.activeWork()).toEqual([{ label: '待发送消息', count: 1, mayCost: false, message: 'unsent' }])

    host.beginQuiesce()
    await host.quiesced()
    expect(world.installs[0].stop).toHaveBeenCalledTimes(1)
    world.lease = { siteId: 'xm', userId: 7, sessionRevision: 2 }
    host.onAccountChanged()
    host.onTransitionSettled()
    await vi.waitFor(() => expect(world.installs).toHaveLength(2))
    world.installs[1].finish()
    await vi.waitFor(async () => expect((await state()).pendingSend.phase).toBe('dispatched'))
    expect(world.sent).toHaveLength(1)
    await close()
  })

  it('writes nothing and tells nothing about the previous customer after a switch', async () => {
    const { world, host, call, state, close } = createFixture()
    await state()
    await vi.waitFor(() => expect(world.installs).toHaveLength(1))
    await call('enqueuePendingSend', { text: '上一个人的话', modelId: 'm', permissionMode: 'ask' })
    host.beginQuiesce()
    await host.quiesced()
    world.lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
    world.events = []
    host.onAccountChanged()
    host.onTransitionSettled()
    await vi.waitFor(() => expect(world.installs).toHaveLength(2))
    world.installs[1].finish()
    await vi.waitFor(async () => expect((await state()).installState.phase).toBe('ready'))
    expect(world.sent).toEqual([])
    expect(world.events.length).toBeGreaterThan(0)
    expect(JSON.stringify(world.events)).not.toContain('上一个人的话')
    await close()
  })

  it('asks before installing a command line tool while running as administrator, and takes no for an answer', async () => {
    showMessageBox.mockReset().mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
    const { world, systemService, call, state, close } = createFixture('win32', 'trusted-only')
    await state()
    await vi.waitFor(async () => expect((await state()).defaultTool.showInstallAction).toBe(true))
    expect(world.installs).toEqual([])
    expect(await call('retryDefaultToolInstall')).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(world.installs).toHaveLength(1))
    expect(showMessageBox).toHaveBeenCalledTimes(2)
    // 「AI 智能体」那一页拿的是同一份，不再问第二遍。
    const ask = vi.fn(async () => 0)
    const elsewhere = resolveSharedElevatedInstallPrompt(systemService, { platform: 'win32', windowsExecutionMode: 'trusted-only', ask })!
    expect(await elsewhere()).toBe(true)
    expect(ask).not.toHaveBeenCalled()
    await close()
  })

  it.each([['win32', 'same-user'], ['darwin', 'trusted-only']] as const)('asks nothing on %s with %s', async (platform, mode) => {
    showMessageBox.mockReset()
    const { world, state, close } = createFixture(platform, mode)
    await state()
    await vi.waitFor(() => expect(world.installs).toHaveLength(1))
    expect(showMessageBox).not.toHaveBeenCalled()
    await close()
  })

  it('shows the upgrade notice until it is read and leaves no listener behind', async () => {
    const { world, call, state, close } = createFixture()
    expect((await state()).upgradeNotice).toMatchObject({ visible: true, previousVersion: '0.2.27', rollbackTargetVersion: null })
    expect(await call('dismissUpgradeNotice', { reason: 'acknowledged' })).toMatchObject({ ok: true })
    expect((await state()).upgradeNotice.visible).toBe(false)
    expect(world.toolListeners.size).toBe(1)
    await close()
    expect(world.toolListeners.size).toBe(0)
    expect(world.installs[0]?.stop).toHaveBeenCalled()
  })

  it('refuses an attachment instead of sending without it', async () => {
    const { world, call, state, close } = createFixture()
    await state()
    await vi.waitFor(() => expect(world.installs).toHaveLength(1))
    await call('enqueuePendingSend', { text: '看附件', attachmentIds: ['a'], modelId: 'm', permissionMode: 'ask' })
    world.installs[0].finish()
    await vi.waitFor(async () => expect((await state()).pendingSend).toMatchObject({ phase: 'dispatch-failed', failureCode: 'ATTACHMENT_REJECTED' }))
    expect(world.sent).toEqual([])
    await close()
  })
})

describe('registered first run', () => {
  const lease = { siteId: 'xm', userId: 7, sessionRevision: 1 } as UiAccountLease

  it('stays away without a chat service or without the tool setup', () => {
    const systemService = { accountToolSetup: {}, subscribeToolsChanged: () => () => undefined }
    expect(createRegisteredFirstRunRuntime({ nativeChat: null, systemService } as never)).toBeNull()
    expect(createRegisteredFirstRunRuntime({ nativeChat: {}, systemService: {} } as never)).toBeNull()
  })

  it('hands over what the chat service says and turns a refusal into an error', async () => {
    const chat = {
      listProviders: vi.fn(async () => ({ ok: true, data: { providers: [{ id: 'codex' }] } })),
      getProviderHistory: vi.fn(async () => ({ ok: true, data: { chosen: 'claude', newest: null } })),
      setDefaultProvider: vi.fn(async () => ({ ok: false, error: { code: 'ACCOUNT_SWITCHED', customerMessage: '账号已切换' } })),
      createConversation: vi.fn(), submitTurn: vi.fn(),
    }
    const ports = createFirstRunChatPorts(chat as never, async () => undefined)
    expect(await ports.listProviders(lease)).toEqual([{ id: 'codex' }])
    expect(await ports.getProviderHistory(lease)).toEqual({ chosen: 'claude', newest: null })
    await expect(ports.saveDefaultProvider(lease, 'codex')).rejects.toThrow('账号已切换')
    expect(chat.setDefaultProvider).toHaveBeenCalledWith({ providerId: 'codex' })
  })
})
