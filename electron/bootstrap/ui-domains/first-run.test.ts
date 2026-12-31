import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockUiBackend } from '../../../xingmang/core'
import { createAccountWorkGate } from '../../account-work-gate'
import type { FirstRunProvider } from '../../first-run/default-tool'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { FirstRunDomainEvent, FirstRunSnapshot } from '../../ui-bridge/core/first-run-contract'
import { firstRunDomain } from '../../ui-bridge/domains/first-run'
import { until } from '../../until.test-support'
import { createFirstRunChatPorts, createFirstRunRuntime, createRegisteredFirstRunRuntime, type FirstRunPorts } from './first-run'
import { resolveSharedElevatedInstallPrompt } from '../elevated-install-prompt'
import { createUiDomainsHost } from './host'

const showMessageBox = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({ dialog: { showMessageBox }, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, shell: { openPath: vi.fn(), showItemInFolder: vi.fn() } }))

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function createDataDirectory(): string {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xingmang-first-run-'))
  directories.push(directory)
  return directory
}

function createFixture(platform: NodeJS.Platform = 'linux', windowsExecutionMode: 'trusted-only' | 'same-user' = 'same-user', userDataDirectory = createDataDirectory()) {
  const world = {
    lease: { siteId: 'xm', userId: 7, sessionRevision: 1 } as UiAccountLease | null,
    offline: false,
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
    accountToolSetup: { retry: vi.fn(async (_provider: string) => undefined) },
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
        id: 'codex', displayName: 'Codex', homepageFeatured: true, availability: world.offline ? 'unavailable' : world.ready ? 'ready' : 'not-installed',
        permissionSupport: world.ready ? { supported: true, modes: ['ask'], defaultMode: 'ask' } : { supported: false },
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
    whenToolReady: vi.fn<FirstRunPorts['whenToolReady']>(async () => ({ status: 'ready' })),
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
    launch: { hadPriorRun: false, currentVersion: '1.0.0', installedRelease: { justUpdated: true, previousVersion: '0.2.27' } as never }, nativeChat: null, resolveConversationWorkspace: undefined, whenChatReady: async () => undefined,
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
  return { world, host, systemService, call, state, close, whenToolReady: vi.mocked(ports.whenToolReady), chat: ports.chat }
}

function recoveryFixture() {
  const fixture = createFixture()
  const { world, host, state, chat } = fixture
  let resume!: () => void
  const held = new Promise<void>(resolve => { resume = resolve })
  async function start(block: 'history' | 'unavailable' | 'rejected') {
    world.offline = true
    const before = await state()
    expect(before.installState.actionHint).toBe('retry')
    const result = await createMockUiBackend().chat.listProviders()
    if (!result.ok || !world.lease) throw new Error('expected a catalog')
    const catalog = { ...result.data, lease: world.lease }
    const list = chat.listProviders
    const reads = vi.spyOn(chat, 'listProviders')
    if (block === 'history') {
      vi.spyOn(chat, 'getProviderHistory').mockImplementationOnce(async () => {
        await held
        return { chosen: 'codex', newest: null }
      })
    } else {
      reads.mockImplementationOnce(async lease => {
        const offline = await list(lease)
        await held
        if (block === 'rejected') throw new Error('offline')
        return offline
      })
    }
    host.onHomeProviders(catalog)
    await until(() => expect(reads).toHaveBeenCalledOnce())
    return { before, catalog, reads }
  }
  return {
    ...fixture, start,
    release() {
      resume()
      return new Promise<void>(resolve => setImmediate(resolve))
    },
    close() {
      resume()
      return fixture.close()
    },
  }
}

describe('first run runtime', () => {
  it('checks the unreachable default only once for concurrent catalogs from the current sign-in', async () => {
    const { world, host, state, chat, close } = createFixture()
    const reads = vi.spyOn(chat, 'listProviders')
    try {
      world.offline = true
      expect((await state()).installState).toMatchObject({ providerId: 'codex', phase: 'idle', actionHint: 'retry' })
      const result = await createMockUiBackend().chat.listProviders()
      if (!result.ok || !world.lease) throw new Error('expected a catalog')
      const current = { ...result.data, lease: world.lease }
      const recovered = { ...current, providers: current.providers.map(tool => ({ ...tool, availability: 'ready' as const })) }
      reads.mockClear()
      host.onHomeProviders({ ...recovered, lease: { ...world.lease, sessionRevision: 0 } })
      host.onHomeProviders({ ...recovered, lease: { ...world.lease, userId: 8 } })
      host.onHomeProviders({ ...recovered, providers: recovered.providers.filter(tool => tool.id !== 'codex') })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(reads).not.toHaveBeenCalled()

      world.offline = false
      world.ready = true
      host.onHomeProviders(recovered)
      host.onHomeProviders(structuredClone(recovered))
      await until(async () => expect((await state()).installState.phase).toBe('ready'))
      host.onHomeProviders(recovered)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(reads).toHaveBeenCalledTimes(1)
      expect(world.installs).toHaveLength(0)
      expect(world.sent).toHaveLength(0)
    } finally {
      await close()
    }
  })

  it.each([null, 'dsh'])('moves the default off DeepSeek as soon as the account loses it, and back again, downloading nothing (chosen: %s)', async (chosen) => {
    const { world, host, systemService, state, chat, close } = createFixture()
    const install = vi.spyOn(systemService, 'installCli')
    let off = false
    vi.spyOn(chat, 'getProviderHistory').mockImplementation(async () => ({ chosen, newest: null }))
    const reads = vi.spyOn(chat, 'listProviders').mockImplementation(async () => (['dsh', 'codex'] as const).map((id) => ({
      id, displayName: id === 'dsh' ? 'DeepSeek' : 'Codex', homepageFeatured: true,
      availability: id === 'codex' ? 'ready' as const : off ? 'not-configured' as const : 'ready' as const,
      permissionSupport: { supported: true, modes: ['ask'], defaultMode: 'ask' }, billingSource: { activeSource: 'xingmang-account' },
    }) satisfies FirstRunProvider))
    try {
      expect((await state()).defaultTool.effectiveProviderId).toBe('dsh')
      const result = await createMockUiBackend().chat.listProviders()
      if (!result.ok || !world.lease) throw new Error('expected a catalog')
      const { lease } = world
      const announce = () => host.onHomeProviders({ ...result.data, lease, providers: result.data.providers.map(tool => ({
        ...tool, availability: tool.id === 'dsh' && off ? 'not-configured' as const : 'ready' as const,
      })) })
      announce()
      off = true
      announce()
      await until(async () => expect((await state()).defaultTool.effectiveProviderId).toBe('codex'))
      expect((await state()).defaultTool.notice).toBe(chosen ? 'DeepSeek 暂时无法使用，已改用 Codex。' : null)
      const { length } = reads.mock.calls
      announce()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(reads).toHaveBeenCalledTimes(length)
      off = false
      announce()
      await until(async () => expect((await state()).defaultTool).toMatchObject({ effectiveProviderId: 'dsh', notice: null }))
      expect(install).not.toHaveBeenCalled()
    } finally {
      await close()
    }
  })

  it('checks again after the same person signs back in before the old check finishes', async () => {
    const { world, host, state, close, start, release } = recoveryFixture()
    try {
      const { catalog, reads } = await start('unavailable')
      host.beginQuiesce()
      await host.quiesced()
      world.lease = { ...catalog.lease, sessionRevision: 2 }
      host.onAccountChanged()
      host.onTransitionSettled()
      world.offline = false
      world.ready = true
      const next = { ...catalog, lease: world.lease }
      host.onHomeProviders(next)
      host.onHomeProviders(next)
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(reads).toHaveBeenCalledTimes(2)
      expect((await state()).installState.phase).toBe('ready')
      await release()
      expect(await state()).toMatchObject({ sessionRevision: 2, defaultTool: { notice: null }, installState: { phase: 'ready' } })
      expect(world.installs).toHaveLength(0)
      expect(world.sent).toHaveLength(0)
    } finally {
      await close()
    }
  })

  it.each([{ siteId: 'xm', userId: 8 }, { siteId: 'api', userId: 7 }] as const)('never blocks the first read for another account ($siteId / $userId) behind a recovery', async owner => {
    const { world, host, state, close, start, release } = recoveryFixture()
    try {
      await start('history')
      host.beginQuiesce()
      await host.quiesced()
      world.lease = { ...owner, sessionRevision: 2 }
      world.offline = false
      world.ready = true
      host.onAccountChanged()
      host.onTransitionSettled()
      expect(await state()).toMatchObject({ sessionRevision: 2, installState: { phase: 'ready' } })
      world.events.length = 0
      await release()
      expect(world.events).toEqual([])
      expect(world.installs).toHaveLength(0)
      expect(world.sent).toHaveLength(0)
    } finally {
      await close()
    }
  })

  it.each(['unavailable', 'rejected'] as const)('restores retry if the new check is %s after the home catalog recovered', async outcome => {
    const { world, host, state, call, close, start, release } = recoveryFixture()
    try {
      const { before, catalog, reads } = await start(outcome)
      expect(await state()).toMatchObject({
        defaultTool: { notice: null },
        installState: { phase: 'checking', actionHint: 'none', retryable: false },
      })
      expect(await call('getDefaultToolResolution')).toMatchObject({ data: { notice: null } })
      world.events.length = 0
      await release()
      expect(world.events).toContainEqual(expect.objectContaining({ type: 'install-state-changed', installState: before.installState }))
      expect(world.events).toContainEqual(expect.objectContaining({ type: 'default-tool-changed', defaultTool: before.defaultTool }))
      expect((await state()).installState.actionHint).toBe('retry')
      world.offline = false
      world.ready = true
      host.onHomeProviders(catalog)
      await until(async () => expect((await state()).installState.phase).toBe('ready'))
      expect(reads).toHaveBeenCalledTimes(2)
      expect(world.installs).toHaveLength(0)
    } finally {
      await close()
    }
  })

  it('repairs only the installed provider and checks again before sending the held message', async () => {
    const { world, systemService, whenToolReady, call, state, close } = createFixture()
    let configured = false
    whenToolReady.mockImplementation(async () => configured
      ? { status: 'ready' }
      : { status: 'needs-attention', reason: '请重试。', action: 'retry' })
    systemService.accountToolSetup.retry.mockImplementation(async () => { configured = true })
    try {
      await state()
      await until(() => expect(world.installs).toHaveLength(1))
      expect(await call('enqueuePendingSend', { text: '你好', modelId: 'm', permissionMode: 'ask' })).toMatchObject({ ok: true })
      world.installs[0].finish()
      await until(async () => expect((await state()).installState.phase).toBe('failed'))
      expect(world.sent).toEqual([])
      expect(await call('retryDefaultToolInstall', {})).toMatchObject({ ok: true })
      await until(async () => expect((await state()).pendingSend.phase).toBe('dispatched'))
      expect(systemService.accountToolSetup.retry).toHaveBeenCalledExactlyOnceWith('codex')
      expect(whenToolReady).toHaveBeenLastCalledWith('codex')
      expect(world.installs).toHaveLength(1)
      expect(world.sent).toHaveLength(1)
    } finally {
      await close()
    }
  })

  it('keeps the waiting message through a failed account switch and sends it once', async () => {
    const { world, host, call, state, close } = createFixture()
    await state()
    await vi.waitFor(() => expect(world.installs).toHaveLength(1))
    expect(await call('enqueuePendingSend', { text: '你好', modelId: 'm', permissionMode: 'ask' })).toMatchObject({ ok: true })
    // 留好了就不用拦着退出；正在装的由安装队列那一问管。
    await until(() => expect(host.activeWork()).toEqual([]))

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

  it('puts the waiting message back into the composer after a restart and never sends it by itself', async () => {
    const directory = createDataDirectory()
    const before = createFixture('linux', 'same-user', directory)
    await before.state()
    await until(() => expect(before.world.installs).toHaveLength(1))
    await before.call('enqueuePendingSend', { text: '等装好再发', skillIds: ['周报整理'], modelId: 'm', permissionMode: 'ask' })
    await before.close()

    const other = createFixture('linux', 'same-user', directory)
    other.world.lease = { siteId: 'xm', userId: 8, sessionRevision: 1 }
    expect((await other.state()).pendingSend.phase).toBe('none')
    await other.close()

    const after = createFixture('linux', 'same-user', directory)
    const { pendingSend } = await after.state()
    expect(pendingSend).toMatchObject({ phase: 'withdrawn', restoreToComposer: true, draft: { text: '等装好再发', skillIds: ['周报整理'] } })
    await until(() => expect(after.world.installs).toHaveLength(1))
    after.world.installs[0].finish()
    await until(async () => expect((await after.state()).installState.phase).toBe('ready'))
    expect(after.world.sent).toEqual([])
    expect(await after.call('withdrawPendingSend', { pendingSendId: pendingSend.pendingSendId })).toMatchObject({ ok: true })
    await after.close()

    const last = createFixture('linux', 'same-user', directory)
    expect((await last.state()).pendingSend.phase).toBe('none')
    await last.close()
  })

  it('brings nothing back that was sent', async () => {
    const directory = createDataDirectory()
    const before = createFixture('linux', 'same-user', directory)
    await before.state()
    await until(() => expect(before.world.installs).toHaveLength(1))
    await before.call('enqueuePendingSend', { text: '发出去了', modelId: 'm', permissionMode: 'ask' })
    before.world.installs[0].finish()
    await until(async () => expect((await before.state()).pendingSend.phase).toBe('dispatched'))
    // 不收尾，等于这时候被强行关掉。
    const after = createFixture('linux', 'same-user', directory)
    expect((await after.state()).pendingSend.phase).toBe('none')
    await after.close()
    await before.close()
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

  it('notes a message on its way beside what the customer typed there, and takes only its own note back', async () => {
    const owner = { siteId: 'xm', userId: 7 }
    let drafts: object[] = [{ conversationId: 'chat-1', text: '另外写的' }]
    const chat = {
      listDrafts: vi.fn(async () => ({ ok: true, data: { owner, drafts } })),
      saveDraft: vi.fn(async ({ owner: _owner, ...draft }: { owner: object }) => { drafts = [draft]; return { ok: true, data: { kept: true } } }),
    }
    const ports = createFirstRunChatPorts(chat as never, async () => undefined)
    await ports.noteSending?.('chat-1', '发出去的')
    expect(drafts).toEqual([{ conversationId: 'chat-1', text: '另外写的', unconfirmedText: '发出去的' }])
    await ports.forgetSending?.('chat-1', '别的一句')
    expect(chat.saveDraft).toHaveBeenCalledTimes(1)
    await ports.forgetSending?.('chat-1', '发出去的')
    expect(drafts).toEqual([{ conversationId: 'chat-1', text: '另外写的' }])
    chat.listDrafts.mockRejectedValueOnce(new Error('disk'))
    await expect(ports.noteSending?.('chat-1', 'x')).resolves.toBeUndefined()
  })
})
